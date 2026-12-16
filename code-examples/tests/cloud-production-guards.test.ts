import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http, { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { classifyModelError } from "../src/core/steering-queue.js";
import {
  NativeModelGateway,
  StickyAffinityRouter,
} from "../src/gateway/model-gateway.js";
import {
  decideRevisionAction,
  executeIdempotentEffect,
  FileCheckpointStore,
} from "../src/runtime/durable-runner.js";
import {
  CallbackIntegrityError,
  freezeCallback,
  InMemoryWriteOnceStore,
  type WriteOnceStore,
} from "../src/runtime/immutable-callback.js";
import { startMcpHttpServer } from "../src/protocols/mcp-http-server.js";
import { TaskQuotaGuard, type QuotaExecution } from "../src/tools/task-quota-guard.js";

function makeAnthropicOkUpstream() {
  let calls = 0;
  const server = createServer((req, res) => {
    calls += 1;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `event: message_start\ndata: ${JSON.stringify({
          type: "message_start",
          message: { usage: { input_tokens: 10, output_tokens: 0 } },
        })}\n\n`
      );
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          delta: { type: "text_delta", text: "ok" },
        })}\n\n`
      );
      res.write(
        `event: message_delta\ndata: ${JSON.stringify({
          type: "message_delta",
          usage: { output_tokens: 4 },
        })}\n\n`
      );
      res.write(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
      res.end();
    });
  });
  return {
    server,
    getCalls: () => calls,
  };
}

async function listenServer(server: http.Server): Promise<{ url: string; port: number }> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind server");
  return { url: `http://127.0.0.1:${addr.port}`, port: addr.port };
}

test("Ch02/Ch12: BoundedRequestBody enforces exact wire bytes (exact pass, +1 byte 413, UTF-8/emoji, 3-image combined) with 0 upstream calls", async () => {
  const upstream = makeAnthropicOkUpstream();
  const up = await listenServer(upstream.server);

  const limitBytes = 256;
  const router = new StickyAffinityRouter([
    { id: "dep-primary", protocolFamily: "anthropic", baseUrl: up.url, zdrCompliant: true, healthy: true },
  ]);
  const gateway = new NativeModelGateway({
    router,
    maxFailovers: 1,
    maxRequestBodyBytes: limitBytes,
  });
  const gw = await gateway.listen();

  try {
    // 1. Exactly at wire-byte limit -> succeeds (200) and calls upstream once.
    const prefix = '{"payload":"';
    const suffix = '"}';
    const exactFill = "a".repeat(limitBytes - Buffer.byteLength(prefix + suffix, "utf8"));
    const exactBody = prefix + exactFill + suffix;
    assert.equal(Buffer.byteLength(exactBody, "utf8"), limitBytes);

    const okRes = await fetch(`${gw.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-session-id": "sess-exact" },
      body: exactBody,
    });
    assert.equal(okRes.status, 200);
    await okRes.text();
    assert.equal(upstream.getCalls(), 1);

    // 2. +1 byte over limit -> 413 locally, 0 additional upstream calls.
    const plusOneBody = prefix + exactFill + "b" + suffix;
    assert.equal(Buffer.byteLength(plusOneBody, "utf8"), limitBytes + 1);
    const overRes = await fetch(`${gw.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-session-id": "sess-plus1" },
      body: plusOneBody,
    });
    assert.equal(overRes.status, 413);
    const overJson = (await overRes.json()) as { error: { type: string; limit_bytes: number } };
    assert.equal(overJson.error.type, "payload_too_large");
    assert.equal(overJson.error.limit_bytes, limitBytes);
    assert.equal(upstream.getCalls(), 1);

    // 3. Multi-byte UTF-8 / emoji: JS .length <= 256, but UTF-8 wire bytes > 256 -> 413!
    const emojiBody = JSON.stringify({ text: "测试🚀".repeat(45) });
    assert.ok(emojiBody.length < limitBytes, `JS length ${emojiBody.length} should be < ${limitBytes}`);
    assert.ok(Buffer.byteLength(emojiBody, "utf8") > limitBytes);
    const utf8Res = await fetch(`${gw.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: emojiBody,
    });
    assert.equal(utf8Res.status, 413);
    await utf8Res.text();
    assert.equal(upstream.getCalls(), 1);

    // 4. Three individually valid Base64 image blobs combined exceed limit -> 413!
    const singleImg = Buffer.alloc(60, 0xab).toString("base64"); // 80 ASCII bytes each
    assert.ok(Buffer.byteLength(JSON.stringify({ images: [singleImg] }), "utf8") < limitBytes);
    const threeImgBody = JSON.stringify({ images: [singleImg, singleImg, singleImg] });
    assert.ok(Buffer.byteLength(threeImgBody, "utf8") > limitBytes);
    const imgRes = await fetch(`${gw.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: threeImgBody,
    });
    assert.equal(imgRes.status, 413);
    await imgRes.text();
    assert.equal(upstream.getCalls(), 1);

    // 5. Subsequent valid request succeeds cleanly after 413s.
    const afterRes = await fetch(`${gw.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-session-id": "sess-after" },
      body: JSON.stringify({ ok: true }),
    });
    assert.equal(afterRes.status, 200);
    await afterRes.text();
    assert.equal(upstream.getCalls(), 2);
  } finally {
    await gateway.close();
    await new Promise<void>((r) => upstream.server.close(() => r()));
  }
});

test("Ch12: BoundedRequestBody rejects chunked upload without Content-Length cleanly with 413 and Connection: close", async () => {
  const upstream = makeAnthropicOkUpstream();
  const up = await listenServer(upstream.server);
  const router = new StickyAffinityRouter([
    { id: "dep-chunked", protocolFamily: "anthropic", baseUrl: up.url, zdrCompliant: true, healthy: true },
  ]);
  const gateway = new NativeModelGateway({
    router,
    maxRequestBodyBytes: 128,
  });
  const gw = await gateway.listen();

  try {
    const response = await new Promise<{ status: number; connection?: string; body: string }>(
      (resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: gw.port,
            path: "/v1/messages",
            method: "POST",
            headers: {
              "content-type": "application/json",
              "transfer-encoding": "chunked",
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => {
              resolve({
                status: res.statusCode ?? 0,
                connection: res.headers.connection,
                body: Buffer.concat(chunks).toString("utf8"),
              });
            });
          }
        );
        req.on("error", () => {
          // Ignore EPIPE/ECONNRESET if server closes after flushing 413 mid-upload.
        });
        req.write('{"chunk1":"' + "x".repeat(80) + '",');
        req.write('"chunk2":"' + "y".repeat(80) + '"}');
        req.end();
      }
    );

    assert.equal(response.status, 413);
    assert.equal(response.connection?.toLowerCase(), "close");
    assert.match(response.body, /payload_too_large/);
    assert.equal(upstream.getCalls(), 0);

    // Server remains healthy for subsequent requests.
    const nextRes = await fetch(`${gw.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"ok":true}',
    });
    assert.equal(nextRes.status, 200);
    await nextRes.text();
    assert.equal(upstream.getCalls(), 1);
  } finally {
    await gateway.close();
    await new Promise<void>((r) => upstream.server.close(() => r()));
  }
});

test("Ch02/Ch12: Upstream 413 does NOT failover; classifyModelError distinguishes payload_too_large from context_overflow", async () => {
  let primaryCalls = 0;
  let backupCalls = 0;

  const primary = createServer((_req, res) => {
    primaryCalls += 1;
    res.writeHead(413, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { type: "request_too_large", message: "Request exceeds 32MB limit" } }));
  });
  const backup = createServer((_req, res) => {
    backupCalls += 1;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
  });

  const p = await listenServer(primary);
  const b = await listenServer(backup);
  const router = new StickyAffinityRouter([
    { id: "dep-a", protocolFamily: "anthropic", baseUrl: p.url, zdrCompliant: true, healthy: true },
    { id: "dep-b", protocolFamily: "anthropic", baseUrl: b.url, zdrCompliant: true, healthy: true },
  ]);
  // Pick a session key that deterministically maps to dep-a (the 413-returning primary).
  let sessionKey = "sess-413-0";
  for (let i = 0; i < 100; i++) {
    const candidate = `sess-413-${i}`;
    if (router.select({ affinityKey: candidate, protocolFamily: "anthropic", skipPin: true })?.id === "dep-a") {
      sessionKey = candidate;
      break;
    }
  }

  const gateway = new NativeModelGateway({ router, maxFailovers: 2 });
  const gw = await gateway.listen();

  try {
    const res = await fetch(`${gw.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-session-id": sessionKey },
      body: '{"ok":true}',
    });
    assert.equal(res.status, 413);
    await res.text();
    assert.equal(primaryCalls, 1);
    assert.equal(backupCalls, 0, "413 payload_too_large must never fail over verbatim to backup deployment");

    // Classifier assertions:
    const http413 = classifyModelError({ status: 413, message: "Payload Too Large" });
    assert.equal(http413.category, "payload_too_large");
    assert.equal(http413.retryable, false);
    assert.equal(http413.triggerCompaction, false);

    const requestTooLarge = classifyModelError({
      status: 413,
      code: "request_too_large",
      message: "Request exceeds maximum body size",
    });
    assert.equal(requestTooLarge.category, "payload_too_large");
    assert.equal(requestTooLarge.retryable, false);
    assert.equal(requestTooLarge.triggerCompaction, false);

    // Genuine token-window overflow still triggers one-shot compaction.
    const tokenOverflow = classifyModelError({
      status: 400,
      code: "context_length_exceeded",
      message: "This model's maximum context length is 200000 tokens.",
    });
    assert.equal(tokenOverflow.category, "context_overflow");
    assert.equal(tokenOverflow.retryable, true);
    assert.equal(tokenOverflow.triggerCompaction, true);
  } finally {
    await gateway.close();
    await new Promise<void>((r) => primary.close(() => r()));
    await new Promise<void>((r) => backup.close(() => r()));
  }
});

test("Ch04/Ch11: TaskQuotaGuard enforces synchronous reservation under 20 concurrent calls at cap=1 (strictly 1 provider call)", async () => {
  const guard = new TaskQuotaGuard("task-001", {
    total: 5,
    buckets: { image: 1 },
  });

  let providerCalls = 0;
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      guard.execute("image", async () => {
        providerCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return {
          kind: "succeeded",
          result: { output: `generated-${i}` },
        };
      })
    )
  );

  assert.equal(providerCalls, 1);
  const succeeded = results.filter((r) => r.metadata?.outcome !== "quota_blocked");
  const blocked = results.filter((r) => r.metadata?.outcome === "quota_blocked");
  assert.equal(succeeded.length, 1);
  assert.equal(blocked.length, 19);
  for (const r of blocked) {
    assert.equal(r.isError, false, "Quota exhaustion must use soft-reject (isError: false)");
    assert.equal(r.metadata?.retryable, false);
    assert.equal(r.metadata?.persistAsSucceededReceipt, false);
  }

  const snap = guard.snapshot();
  assert.equal(snap.totalUsed, 1);
  assert.equal(snap.totalInFlight, 0);
  assert.equal(snap.softRejectedCount, 19);
  assert.equal(snap.buckets.image?.remaining, 0);
});

test("Ch04/Ch07: TaskQuotaGuard shares budget across parent + subagents while isolating separate tasks", async () => {
  const sharedTaskGuard = new TaskQuotaGuard("task-shared", {
    total: 2,
    buckets: { image: 2, audio: 2 },
  });
  const otherTaskGuard = new TaskQuotaGuard("task-isolated", {
    total: 2,
    buckets: { image: 2 },
  });

  let sharedExecutions = 0;
  const runActor = (actor: string, bucket: string) =>
    sharedTaskGuard.execute(bucket, async () => {
      sharedExecutions += 1;
      await new Promise((r) => setTimeout(r, 10));
      return { kind: "succeeded", result: { output: `${actor}:${bucket}` } };
    });

  // Parent + 2 subagents racing concurrently for 2 total slots across buckets.
  const outcomes = await Promise.all([
    runActor("parent", "image"),
    runActor("subagent-1", "image"),
    runActor("subagent-2", "audio"),
    runActor("subagent-2", "image"),
  ]);

  assert.equal(sharedExecutions, 2);
  assert.equal(outcomes.filter((r) => r.metadata?.outcome === "quota_blocked").length, 2);

  // Separate task remains completely unaffected.
  const isolatedRes = await otherTaskGuard.execute("image", async () => ({
    kind: "succeeded",
    result: { output: "isolated-ok" },
  }));
  assert.equal(isolatedRes.output, "isolated-ok");
  assert.equal(otherTaskGuard.snapshot().totalUsed, 1);
});

test("Ch04: TaskQuotaGuard handles bucket vs total caps, unknown buckets fail-closed, and limit validation", async () => {
  assert.throws(() => new TaskQuotaGuard("", { total: 1, buckets: { a: 1 } }));
  assert.throws(() => new TaskQuotaGuard("t", { total: -1, buckets: { a: 1 } }));
  assert.throws(() => new TaskQuotaGuard("t", { total: Number.NaN, buckets: { a: 1 } }));
  assert.throws(() => new TaskQuotaGuard("t", { total: 1, buckets: { a: Number.POSITIVE_INFINITY } }));

  // Bucket sufficient (5), total exhausted (1).
  const totalTight = new TaskQuotaGuard("task-total-tight", {
    total: 1,
    buckets: { image: 5, audio: 5 },
  });
  await totalTight.execute("image", async () => ({ kind: "succeeded", result: { output: "ok" } }));
  const totalBlocked = await totalTight.execute("audio", async () => {
    throw new Error("should not execute");
  });
  assert.equal(totalBlocked.isError, false);
  assert.equal(totalBlocked.metadata?.outcome, "quota_blocked");

  // Total sufficient (5), bucket exhausted (1).
  const bucketTight = new TaskQuotaGuard("task-bucket-tight", {
    total: 5,
    buckets: { image: 1, audio: 5 },
  });
  await bucketTight.execute("image", async () => ({ kind: "succeeded", result: { output: "ok" } }));
  const bucketBlocked = await bucketTight.execute("image", async () => {
    throw new Error("should not execute");
  });
  assert.equal(bucketBlocked.isError, false);
  assert.equal(bucketBlocked.metadata?.outcome, "quota_blocked");
  const audioOk = await bucketTight.execute("audio", async () => ({
    kind: "succeeded",
    result: { output: "audio-ok" },
  }));
  assert.equal(audioOk.output, "audio-ok");

  // Unknown bucket & prototype key names fail closed (`isError: true`).
  for (const badBucket of ["video", "toString", "constructor", "__proto__"]) {
    const res = await bucketTight.execute(badBucket, async () => {
      throw new Error("must not run");
    });
    assert.equal(res.isError, true);
    assert.equal(res.metadata?.outcome, "unknown_bucket");
  }
});

test("Ch04/Ch11: TaskQuotaGuard refunds explicit failures/throws once and retains reservation on unknown outcomes", async () => {
  const guard = new TaskQuotaGuard("task-refund", {
    total: 2,
    buckets: { image: 2 },
  });

  // 1. Explicit failure -> refunded once.
  const failedRes = await guard.execute("image", async () => ({
    kind: "failed",
    result: { output: "provider 503", isError: true },
  }));
  assert.equal(failedRes.isError, true);
  assert.equal(guard.snapshot().totalRemaining, 2);

  // 2. Unexpected throw -> refunded once and rethrown.
  await assert.rejects(
    guard.execute("image", async () => {
      throw new Error("socket reset before send");
    }),
    /socket reset/
  );
  assert.equal(guard.snapshot().totalRemaining, 2);

  // 3. Unknown outcome (timeout after send) -> reservation HELD pending reconciliation.
  const unknownRes = await guard.execute("image", async () => ({
    kind: "unknown",
    result: { output: "provider timed out; outcome unknown", isError: true },
  }));
  assert.equal(unknownRes.isError, true);
  assert.equal(guard.snapshot().totalUnknownHeld, 1);
  assert.equal(guard.snapshot().totalRemaining, 1);

  // 4. Only 1 slot remains now.
  const ok = await guard.execute("image", async () => ({
    kind: "succeeded",
    result: { output: "final-ok" },
  }));
  assert.equal(ok.output, "final-ok");
  assert.equal(guard.snapshot().totalRemaining, 0);

  const blocked = await guard.execute("image", async () => {
    throw new Error("must not run");
  });
  assert.equal(blocked.isError, false);
  assert.equal(blocked.metadata?.outcome, "quota_blocked");
});

test("Ch04/Ch08: Soft-rejected quota result is NOT persisted as a succeeded idempotent receipt, and replays do not re-consume quota", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aae-quota-durable-"));
  try {
    const store = new FileCheckpointStore(dir);
    const cp = {
      sessionId: "sess-quota-1",
      tenantId: "tenant-a",
      status: "running" as const,
      messages: [],
      completedEffects: {},
      updatedAt: new Date().toISOString(),
    };
    await store.save(cp);

    // Exhausted guard returns soft-reject (`isError: false`, `outcome: "quota_blocked"`).
    const exhaustedGuard = new TaskQuotaGuard("task-001", { total: 0, buckets: { image: 0 } });
    const blockedRun = await executeIdempotentEffect(
      store,
      cp,
      "idem-img-001",
      async () =>
        exhaustedGuard.execute("image", async () => ({
          kind: "succeeded",
          result: { output: "never" },
        }))
    );
    assert.equal(blockedRun.replayed, false);
    assert.equal(blockedRun.result.isError, false);
    assert.equal(blockedRun.result.metadata?.outcome, "quota_blocked");

    // Verify NO succeeded receipt was written on disk; a subsequent attempt with available quota runs!
    const freshGuard = new TaskQuotaGuard("task-002", { total: 1, buckets: { image: 1 } });
    const realRun = await executeIdempotentEffect(
      store,
      blockedRun.checkpoint,
      "idem-img-001",
      async () =>
        freshGuard.execute("image", async () => ({
          kind: "succeeded",
          result: { output: "asset-v1" },
        }))
    );
    assert.equal(realRun.replayed, false);
    assert.equal(realRun.result.output, "asset-v1");
    assert.equal(freshGuard.snapshot().totalUsed, 1);

    // Replaying the same idempotency key hits the durable receipt BEFORE invoking the quota guard.
    const replayRun = await executeIdempotentEffect(
      store,
      realRun.checkpoint,
      "idem-img-001",
      async () =>
        freshGuard.execute("image", async () => {
          throw new Error("replay must not re-run or re-consume quota");
        })
    );
    assert.equal(replayRun.replayed, true);
    assert.equal(replayRun.result.output, "asset-v1");
    assert.equal(freshGuard.snapshot().softRejectedCount, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Ch08: ImmutableCallbackFreeze resolves racing rolling-config replicas to one digest across push & poll paths", async () => {
  const store = new InMemoryWriteOnceStore();
  const key = "tenant-a/task-001/v1/external-receipt.json";
  const baseResultBytes = Buffer.from(
    JSON.stringify({ taskId: "task-001", revision: 1, status: "succeeded" }),
    "utf8"
  );

  // Replica A has steer billing ON; Replica B has steer billing OFF. Both race simultaneously.
  const [resA, resB] = await Promise.all([
    freezeCallback(store, key, baseResultBytes, ["cmd-002", "cmd-001", "cmd-001"]),
    freezeCallback(store, key, baseResultBytes),
  ]);

  assert.equal([resA.status, resB.status].filter((s) => s === "created").length, 1);
  assert.equal([resA.status, resB.status].filter((s) => s === "existing").length, 1);
  assert.equal(resA.sha256, resB.sha256, "Push and poll paths must observe identical SHA-256");
  assert.equal(Buffer.compare(resA.body, resB.body), 0, "Winning bytes must be identical");

  // If Replica A won, delivered_command_ids is deduplicated and stably sorted.
  const parsed = JSON.parse(Buffer.from(resA.body).toString("utf8")) as {
    taskId: string;
    delivered_command_ids?: string[];
  };
  assert.equal(parsed.taskId, "task-001");
  if (resA.status === "created") {
    assert.deepEqual(parsed.delivered_command_ids, ["cmd-001", "cmd-002"]);
  }

  // Flipping config later on recovery/poll NEVER changes historical digest.
  const laterPoll = await freezeCallback(store, key, baseResultBytes, ["cmd-999"]);
  assert.equal(laterPoll.status, "existing");
  assert.equal(laterPoll.sha256, resA.sha256);
  assert.equal(Buffer.compare(laterPoll.body, resA.body), 0);
});

test("Ch08: ImmutableCallbackFreeze enforces maxBytes safe fallback and rejects mismatched or corrupted objects", async () => {
  const store = new InMemoryWriteOnceStore();
  const baseResultBytes = Buffer.from(
    JSON.stringify({ taskId: "task-002", revision: 2, status: "succeeded" }),
    "utf8"
  );

  // 1. Optional delivered list exceeds maxBytes -> falls back cleanly to exact base result bytes.
  const fallback = await freezeCallback(
    store,
    "tenant-a/task-002/v2/external-receipt.json",
    baseResultBytes,
    ["cmd-very-long-identifier-exceeding-limit"],
    { maxBytes: baseResultBytes.byteLength + 5 }
  );
  assert.equal(fallback.status, "created");
  assert.equal(fallback.deliveredListOmitted, true);
  assert.equal(Buffer.compare(fallback.body, baseResultBytes), 0);

  // 2. Post-freeze crash recovery reads the exact frozen object back.
  const recovered = await freezeCallback(
    store,
    "tenant-a/task-002/v2/external-receipt.json",
    baseResultBytes,
    ["cmd-a"]
  );
  assert.equal(recovered.status, "existing");
  assert.equal(recovered.sha256, fallback.sha256);

  // 3. Foreign/mismatched base result at same key MUST throw CallbackIntegrityError.
  const foreignResultBytes = Buffer.from(
    JSON.stringify({ taskId: "task-999", revision: 2, status: "succeeded" }),
    "utf8"
  );
  await assert.rejects(
    freezeCallback(store, "tenant-a/task-002/v2/external-receipt.json", foreignResultBytes),
    CallbackIntegrityError
  );

  // 4. Corrupted non-JSON payload in store MUST throw CallbackIntegrityError.
  await store.putIfAbsent("tenant-a/corrupt/external-receipt.json", Buffer.from("{bad-json", "utf8"));
  await assert.rejects(
    freezeCallback(store, "tenant-a/corrupt/external-receipt.json", baseResultBytes),
    CallbackIntegrityError
  );
});

test("Ch08/Ch11: decideRevisionAction prevents A -> B -> A state drift and stale historical success reuse", () => {
  // 1. A succeeded -> B explicitly rejected -> remote is still A (local readiness drifted): reconcile!
  assert.equal(
    decideRevisionAction("revision-a", { kind: "known", revision: "revision-a", healthy: true }, "rejected"),
    "reconcile"
  );
  // 2. A succeeded -> B succeeded -> rolling back to A: must re-apply A!
  assert.equal(
    decideRevisionAction("revision-a", { kind: "known", revision: "revision-b", healthy: true }, "succeeded"),
    "apply"
  );
  // 3. B timed out (unknown outcome / unknown remote): pause writes and reconcile!
  assert.equal(
    decideRevisionAction("revision-b", { kind: "unknown" }, "unknown"),
    "reconcile"
  );
  // 4. B explicitly failed -> resubmitting B while remote is still A: fresh apply allowed!
  assert.equal(
    decideRevisionAction("revision-b", { kind: "known", revision: "revision-a", healthy: true }, "rejected"),
    "apply"
  );
  // 5. A previously succeeded, but current health check fails: historical receipt cannot claim ready!
  assert.equal(
    decideRevisionAction("revision-a", { kind: "known", revision: "revision-a", healthy: false }, "succeeded"),
    "reconcile"
  );
  // 6. A previously succeeded AND remote currently serves healthy A: safe to reuse!
  assert.equal(
    decideRevisionAction("revision-a", { kind: "known", revision: "revision-a", healthy: true }, "succeeded"),
    "reuse"
  );
  // 7. Remote target absent (deleted/recreated) even if A succeeded earlier: must apply!
  assert.equal(
    decideRevisionAction("revision-a", { kind: "absent" }, "succeeded"),
    "apply"
  );
  // 8. Malformed blank remote revision string returns reconcile fail-closed (Codex P2-4).
  assert.equal(
    decideRevisionAction("revision-a", { kind: "known", revision: "   ", healthy: true }, "succeeded"),
    "reconcile"
  );
});

test("Ch04/Ch08: CR regression — recovery never persists quota soft-reject, unknown keeps pending intent, malformed outcomes hold quota, reconcileUnknown resolves", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aae-cr-quota-"));
  try {
    const store = new FileCheckpointStore(dir);
    const makeCp = (sessionId: string) => ({
      sessionId,
      tenantId: "tenant-a",
      status: "running" as const,
      messages: [],
      completedEffects: {},
      updatedAt: new Date().toISOString(),
    });

    // 1. P1-1: Crash leaves "pending"; reconcile() returns quota soft-reject -> MUST reject and keep "pending", NOT save "succeeded"!
    const cp1 = makeCp("sess-p1-1");
    await store.save(cp1);
    await assert.rejects(
      executeIdempotentEffect(
        store,
        cp1,
        "idem-p1-1",
        async () => {
          throw new Error("crash after send");
        },
        { tenantId: "tenant-a" }
      ),
      /crash after send/
    );
    const exhaustedGuard = new TaskQuotaGuard("task-p1-1", { total: 0, buckets: { image: 0 } });
    await assert.rejects(
      executeIdempotentEffect(
        store,
        cp1,
        "idem-p1-1",
        async () => {
          throw new Error("must not re-execute");
        },
        {
          tenantId: "tenant-a",
          reconcile: async () =>
            exhaustedGuard.execute("image", async () => ({
              kind: "succeeded",
              result: { output: "never" },
            })),
        }
      ),
      /keeping "pending"/
    );
    // Legacy checkpoint with a soft-reject entry must also NOT be replayed as succeeded.
    const legacyCp = {
      ...makeCp("sess-legacy-soft"),
      completedEffects: {
        "idem-legacy-soft": {
          output: "Quota exhausted",
          isError: false,
          metadata: { outcome: "quota_blocked", persistAsSucceededReceipt: false },
        },
      },
    };
    let legacyRan = 0;
    const legacyOut = await executeIdempotentEffect(
      store,
      legacyCp,
      "idem-legacy-soft",
      async () => {
        legacyRan += 1;
        return { output: "real-success" };
      },
      { tenantId: "tenant-a" }
    );
    assert.equal(legacyRan, 1);
    assert.equal(legacyOut.replayed, false);
    assert.equal(legacyOut.result.output, "real-success");

    // 2. P1-2: `unknown` outcome holds quota AND preserves `"pending"` intent (both with isError:true and omitted isError).
    const cp2 = makeCp("sess-p1-2");
    await store.save(cp2);
    const guard2 = new TaskQuotaGuard("task-p1-2", { total: 2, buckets: { image: 2 } });
    let providerCalls = 0;
    const firstUnknown = await executeIdempotentEffect(
      store,
      cp2,
      "idem-p1-2",
      async () =>
        guard2.execute("image", async () => {
          providerCalls += 1;
          // Intentionally omit `isError` on unknown result to verify guard normalizes it!
          return { kind: "unknown", result: { output: "timed out after send" } };
        }),
      { tenantId: "tenant-a" }
    );
    assert.equal(firstUnknown.result.isError, true);
    assert.equal(firstUnknown.result.metadata?.preservePendingIntent, true);
    assert.equal(guard2.snapshot().totalUnknownHeld, 1);
    assert.equal(providerCalls, 1);

    // Calling again WITHOUT reconcile() MUST throw (pending still on disk -> zero duplicate provider call!).
    await assert.rejects(
      executeIdempotentEffect(
        store,
        firstUnknown.checkpoint,
        "idem-p1-2",
        async () => {
          providerCalls += 1;
          return { output: "duplicate" };
        },
        { tenantId: "tenant-a" }
      ),
      /unresolved "pending" intent/
    );
    assert.equal(providerCalls, 1);

    // Reconciling the held unknown quota slot by unique reservationId updates accounting cleanly once-and-only-once.
    const firstReservationId = String(firstUnknown.result.metadata?.reservationId ?? "");
    assert.ok(firstReservationId.length > 0);
    assert.equal(guard2.reconcileUnknown(firstReservationId, "failed"), true);
    assert.equal(guard2.snapshot().totalUnknownHeld, 0);
    assert.equal(guard2.snapshot().totalRemaining, 2);
    assert.equal(guard2.reconcileUnknown(firstReservationId, "failed"), false);

    // P1-2 (round 2): Duplicate failure notification for A MUST NOT release B's held unknown slot!
    const guardDup = new TaskQuotaGuard("task-dup-reconcile", { total: 2, buckets: { image: 2 } });
    const unkA = await guardDup.execute("image", async () => ({
      kind: "unknown",
      result: { output: "A timed out" },
    }));
    const unkB = await guardDup.execute("image", async () => ({
      kind: "unknown",
      result: { output: "B timed out" },
    }));
    const idA = String(unkA.metadata?.reservationId ?? "");
    const idB = String(unkB.metadata?.reservationId ?? "");
    assert.notEqual(idA, idB);
    assert.equal(guardDup.reconcileUnknown(idA, "failed"), true);
    // Duplicate notification for A returns false and leaves B held!
    assert.equal(guardDup.reconcileUnknown(idA, "failed"), false);
    assert.equal(guardDup.snapshot().totalUnknownHeld, 1);
    assert.equal(guardDup.snapshot().totalRemaining, 1);
    // Only 1 more call (C) may run; D is soft-blocked (so total real provider calls <= 2).
    const callC = await guardDup.execute("image", async () => ({
      kind: "succeeded",
      result: { output: "C-ok" },
    }));
    assert.equal(callC.output, "C-ok");
    const callD = await guardDup.execute("image", async () => {
      throw new Error("D must be blocked while B is still held");
    });
    assert.equal(callD.metadata?.outcome, "quota_blocked");
    // B finally reconciles cleanly!
    assert.equal(guardDup.reconcileUnknown(idB, "succeeded"), true);
    assert.equal(guardDup.snapshot().totalUnknownHeld, 0);
    assert.equal(guardDup.snapshot().totalUsed, 2);

    // 3. P1-3 & round-2 P1-1/P2-3: Malformed / contradictory outcomes (including failed+unknown and `{ toString: 1 }`)
    //    NEVER refund quota, NEVER leak `inFlight`, and NEVER clear `"pending"` or write `"succeeded"`.
    const guard3 = new TaskQuotaGuard("task-p1-3", { total: 7, buckets: { image: 7 } });
    const badReturns: unknown[] = [
      null,
      undefined,
      { kind: "oops", result: { output: "?" } },
      { kind: { toString: 1 }, result: { output: "unstringifiable kind" } },
      { kind: "succeeded", result: {} },
      { kind: "succeeded", result: { output: "contradiction", isError: true } },
      { kind: "failed", result: { output: "uncertain", metadata: { outcome: "unknown" } } },
    ];
    for (let i = 0; i < badReturns.length; i++) {
      const cpBad = makeCp(`sess-bad-${i}`);
      await store.save(cpBad);
      const res = await executeIdempotentEffect(
        store,
        cpBad,
        `idem-bad-${i}`,
        async () => guard3.execute("image", async () => badReturns[i] as QuotaExecution),
        { tenantId: "tenant-a" }
      );
      assert.equal(res.result.isError, true);
      assert.equal(res.result.metadata?.preservePendingIntent, true);
      // Confirm `"pending"` stayed on disk so retrying without reconcile MUST fail closed!
      await assert.rejects(
        executeIdempotentEffect(
          store,
          res.checkpoint,
          `idem-bad-${i}`,
          async () => {
            throw new Error("must not re-execute");
          },
          { tenantId: "tenant-a" }
        ),
        /unresolved "pending" intent/
      );
    }
    assert.equal(guard3.snapshot().totalInFlight, 0);
    assert.equal(guard3.snapshot().totalUnknownHeld, badReturns.length);
    assert.equal(guard3.snapshot().totalRemaining, 0);

    // Round-2 P2-1: Malformed runtime receipts in reconcile() (`isError: "true"`) and direct effectFn (`{}`) keep `"pending"`.
    const cpMalformed = makeCp("sess-malformed-receipt");
    await store.save(cpMalformed);
    const emptyOut = await executeIdempotentEffect(
      store,
      cpMalformed,
      "idem-empty-obj",
      async () => ({} as unknown as { output: string }),
      { tenantId: "tenant-a" }
    );
    assert.equal(emptyOut.replayed, false);
    await assert.rejects(
      executeIdempotentEffect(
        store,
        emptyOut.checkpoint,
        "idem-empty-obj",
        async () => {
          throw new Error("must not re-execute after malformed {}");
        },
        {
          tenantId: "tenant-a",
          reconcile: async () =>
            ({ output: "declined", isError: "true" } as unknown as { output: string; isError: boolean }),
        }
      ),
      /Reconciliation failed/
    );

    // `{ kind: "failed", result: { output: "declined" } }` (omitting isError) refunds quota AND does NOT write succeeded!
    const guard4 = new TaskQuotaGuard("task-p1-4", { total: 1, buckets: { image: 1 } });
    const cp4 = makeCp("sess-p1-4");
    await store.save(cp4);
    const failedRes = await executeIdempotentEffect(
      store,
      cp4,
      "idem-p1-4",
      async () =>
        guard4.execute("image", async () => ({
          kind: "failed",
          result: { output: "declined without isError" },
        })),
      { tenantId: "tenant-a" }
    );
    assert.equal(failedRes.result.isError, true);
    assert.equal(guard4.snapshot().totalRemaining, 1);
    const retryOk = await executeIdempotentEffect(
      store,
      failedRes.checkpoint,
      "idem-p1-4",
      async () =>
        guard4.execute("image", async () => ({
          kind: "succeeded",
          result: { output: "ok-after-failed" },
        })),
      { tenantId: "tenant-a" }
    );
    assert.equal(retryOk.replayed, false);
    assert.equal(retryOk.result.output, "ok-after-failed");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Ch08: CR regression — ImmutableCallbackFreeze defeats post-await buffer/options mutation and strict RFC 8259 rejects unsafe ints, duplicate keys & invalid UTF-8", async () => {
  const inner = new InMemoryWriteOnceStore();
  let releasePut!: () => void;
  const gate = new Promise<void>((r) => {
    releasePut = r;
  });
  const delayedStore: WriteOnceStore = {
    get: (k) => inner.get(k),
    putIfAbsent: async (k, body) => {
      await gate;
      return inner.putIfAbsent(k, body);
    },
  };

  // Pre-seed key with {"a":1}
  await inner.putIfAbsent("k-mutate", Buffer.from('{"a":1}', "utf8"));
  const mutableInput = Buffer.from('{"a":2}', "utf8");
  const mutableOptions = { maxBytes: 7 };
  const pending = freezeCallback(delayedStore, "k-mutate", mutableInput, undefined, mutableOptions);

  // Mutate BOTH caller buffer and caller options BEFORE putIfAbsent resolves (Codex P1-4)!
  Buffer.from('{"a":1}', "utf8").copy(mutableInput);
  mutableOptions.maxBytes = 500;
  releasePut();

  await assert.rejects(pending, CallbackIntegrityError);

  // Also test options.maxBytes mutation alone on a larger existing object:
  await inner.putIfAbsent(
    "k-maxbytes",
    Buffer.from('{"a":1,"delivered_command_ids":["cmd-1","cmd-2"]}', "utf8")
  );
  const opts2 = { maxBytes: 7 };
  const pending2 = freezeCallback(inner, "k-maxbytes", Buffer.from('{"a":1}', "utf8"), undefined, opts2);
  opts2.maxBytes = 500;
  await assert.rejects(pending2, CallbackIntegrityError);

  // P1-5a: Unsafe >53-bit integer rejected on BOTH creation and verification!
  await assert.rejects(
    freezeCallback(inner, "k-big", Buffer.from('{"id":9007199254740993}', "utf8"), ["cmd-1"]),
    CallbackIntegrityError
  );
  await inner.putIfAbsent("k-big-existing", Buffer.from('{"id":9007199254740992}', "utf8"));
  await assert.rejects(
    freezeCallback(inner, "k-big-existing", Buffer.from('{"id":9007199254740993}', "utf8")),
    CallbackIntegrityError
  );

  // P1-5b: Duplicate JSON keys in existing object rejected!
  await inner.putIfAbsent("k-dup-key", Buffer.from('{"a":9,"a":1}', "utf8"));
  await assert.rejects(
    freezeCallback(inner, "k-dup-key", Buffer.from('{"a":1}', "utf8")),
    CallbackIntegrityError
  );

  // P1-5c: Duplicate delivered_command_ids key (first invalid [null], second []) rejected!
  await inner.putIfAbsent(
    "k-dup-delivered",
    Buffer.from('{"a":1,"delivered_command_ids":[null],"delivered_command_ids":[]}', "utf8")
  );
  await assert.rejects(
    freezeCallback(inner, "k-dup-delivered", Buffer.from('{"a":1}', "utf8")),
    CallbackIntegrityError
  );

  // P1-5d: Invalid UTF-8 byte 0xff and leading UTF-8 BOM rejected!
  const badUtf8 = Buffer.concat([Buffer.from('{"s":"', "utf8"), Buffer.from([0xff]), Buffer.from('"}', "utf8")]);
  await assert.rejects(freezeCallback(inner, "k-utf8", badUtf8), CallbackIntegrityError);
  const bomJson = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}', "utf8")]);
  await assert.rejects(freezeCallback(inner, "k-bom", bomJson), CallbackIntegrityError);

  // Round-2 P1-3: Unpaired UTF-16 surrogate in deliveredCommandIds MUST fail BEFORE writing!
  await assert.rejects(
    freezeCallback(inner, "k-lone-surrogate", Buffer.from("{}", "utf8"), ["\uD800"]),
    CallbackIntegrityError
  );
  assert.equal(await inner.get("k-lone-surrogate"), undefined, "Rejected candidate must never be persisted");

  // Round-2 P2-2: Extreme scientific exponents compare losslessly via BigInt exponent!
  await inner.putIfAbsent("k-extreme-exp", Buffer.from('{"v":0.1e-9007199254740991}', "utf8"));
  await assert.rejects(
    freezeCallback(inner, "k-extreme-exp", Buffer.from('{"v":0.01e-9007199254740991}', "utf8")),
    CallbackIntegrityError
  );
});

test("Ch02/Ch12/Ch13: CR regression — HTTP 413 precedence, raw non-UTF-8 upstream error passthrough, and MCP maxBodyBytes validation", async () => {
  // P2-1: HTTP 413 takes precedence over fuzzy rate-limit/quota wording; 400 + payload_too_large recognized.
  for (const sample of [
    { status: 413, message: "rate limit exceeded" },
    { status: 413, message: "Too many tokens, please wait" },
    { status: 413, code: "insufficient_quota", message: "Billing limit" },
    { status: 400, message: "Error: payload_too_large" },
  ]) {
    const c = classifyModelError(sample);
    assert.equal(c.category, "payload_too_large");
    assert.equal(c.retryable, false);
    assert.equal(c.triggerCompaction, false);
  }

  // P2-2: Upstream 413 with raw ISO-8859-1 byte 0xe9 passes through byte-for-byte without U+FFFD corruption.
  const latin1Payload = Buffer.from([0x63, 0x61, 0x66, 0xe9]); // "café" in ISO-8859-1
  const upstream = createServer((_req, res) => {
    res.writeHead(413, { "content-type": "text/plain; charset=iso-8859-1" });
    res.end(latin1Payload);
  });
  const up = await listenServer(upstream);
  const router = new StickyAffinityRouter([
    { id: "dep-latin1", protocolFamily: "anthropic", baseUrl: up.url, zdrCompliant: true, healthy: true },
  ]);
  const gateway = new NativeModelGateway({ router });
  const gw = await gateway.listen();
  try {
    const res = await fetch(`${gw.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"ok":true}',
    });
    assert.equal(res.status, 413);
    const raw = Buffer.from(await res.arrayBuffer());
    assert.equal(Buffer.compare(raw, latin1Payload), 0, "Non-UTF-8 error bytes must pass through verbatim");
  } finally {
    await gateway.close();
    await new Promise<void>((r) => upstream.close(() => r()));
  }

  // P2-3: MCP HTTP server rejects invalid maxBodyBytes at startup (instead of failing with 500 on first POST).
  await assert.rejects(
    startMcpHttpServer({
      serverName: "test-mcp",
      serverVersion: "1.0.0",
      tools: [],
      maxBodyBytes: Number.NaN,
    }),
    RangeError
  );
  await assert.rejects(
    startMcpHttpServer({
      serverName: "test-mcp",
      serverVersion: "1.0.0",
      tools: [],
      maxBodyBytes: -1,
    }),
    RangeError
  );
});
