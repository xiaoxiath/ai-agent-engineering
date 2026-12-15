import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compactContext } from "../src/context/compactor.js";
import { runAgentLoop } from "../src/core/agent-loop.js";
import { EventBus } from "../src/core/events.js";
import { OpenAICompatibleProvider, ScriptedModelProvider } from "../src/core/mock-provider.js";
import type { Message, ModelProvider, RegisteredTool } from "../src/core/types.js";
import { createWorkspaceHygieneTools } from "../src/examples/local-hygiene-mcp-demo.js";
import { runMinimalDemo } from "../src/examples/minimal-50-line-loop.js";
import {
  NativeModelGateway,
  StickyAffinityRouter,
  type UpstreamDeployment,
} from "../src/gateway/model-gateway.js";
import { SessionCostTracker } from "../src/observability/cost-tracker.js";
import { GenAiTelemetryCollector } from "../src/observability/telemetry.js";
import { AgUiReplayBuffer } from "../src/protocols/ag-ui-stream.js";
import { startMcpHttpServer, StatelessMcpHttpClient } from "../src/protocols/mcp-http-server.js";
import {
  encodeMcpParamValue,
  MCP_PROTOCOL_VERSION,
  StatelessMcpHandler,
} from "../src/protocols/mcp-stateless-http.js";
import {
  executeIdempotentEffect,
  FileCheckpointStore,
  type SessionCheckpoint,
} from "../src/runtime/durable-runner.js";
import { JsonlEventStore } from "../src/runtime/event-store.js";
import { createApprovalGrant, createPolicyHook } from "../src/security/policy-engine.js";

test("P0-1: OpenAICompatibleProvider preserves abnormal finish_reason with tool_calls and runAgentLoop executes ZERO tools", async () => {
  let reqIndex = 0;
  const payloads = [
    // Case 1: finish_reason = "length" WITH syntactically valid tool_calls -> must NOT overwrite to "tool_calls"
    {
      choices: [
        {
          finish_reason: "length",
          message: {
            role: "assistant",
            content: "Deleting file...",
            tool_calls: [
              {
                id: "call-len-1",
                type: "function",
                function: { name: "delete_record", arguments: '{"id":"REC-1"}' },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 100, completion_tokens: 30 },
    },
    // Recovery after paired [TRUNCATED_TOOL_CALL] error
    {
      choices: [
        {
          finish_reason: "stop",
          message: { role: "assistant", content: "Aborted deletion after truncation notice." },
        },
      ],
      usage: { prompt_tokens: 140, completion_tokens: 12 },
    },
    // Case 2: finish_reason = "content_filter" WITH tool_calls -> must fail closed with ZERO execution
    {
      choices: [
        {
          finish_reason: "content_filter",
          message: {
            role: "assistant",
            content: "Filtered response",
            tool_calls: [
              {
                id: "call-cf-1",
                type: "function",
                function: { name: "delete_record", arguments: '{"id":"REC-2"}' },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 100, completion_tokens: 15 },
    },
    // Case 3: unknown/error upstream finish_reason WITH tool_calls -> must map to "error" and execute ZERO tools
    {
      choices: [
        {
          finish_reason: "upstream_internal_error",
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "call-err-1",
                type: "function",
                function: { name: "delete_record", arguments: '{"id":"REC-3"}' },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 100, completion_tokens: 10 },
    },
  ];

  const server = http.createServer((_req, res) => {
    const body = payloads[reqIndex++] ?? payloads[payloads.length - 1]!;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  let sideEffects = 0;
  const deleteTool: RegisteredTool = {
    definition: {
      name: "delete_record",
      description: "Deletes a record",
      parameters: {
        type: "object",
        properties: { id: { type: "string", description: "Record ID" } },
        required: ["id"],
      },
      sideEffect: "irreversible",
    },
    async execute() {
      sideEffects++;
      return { output: "deleted", isError: false };
    },
  };

  try {
    const provider = new OpenAICompatibleProvider({
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: "test-key",
    });

    // Case 1: length + tool_calls -> 0 executions, paired [TRUNCATED_TOOL_CALL], recovers on step 2
    const rLen = await runAgentLoop([{ role: "user", content: "Clean REC-1", provenance: "trusted_user" }], {
      model: "gpt-test",
      systemPrompt: "Test",
      provider,
      tools: [deleteTool],
    });
    assert.equal(sideEffects, 0);
    assert.equal(rLen.stopReason, "completed");
    assert.ok(
      rLen.messages.some(
        (m) => m.role === "tool" && m.toolCallId === "call-len-1" && m.content.includes("[TRUNCATED_TOOL_CALL]")
      )
    );

    // Case 2: content_filter + tool_calls -> 0 executions, paired [ABNORMAL_MODEL_FINISH], stopReason="error"
    const rFilter = await runAgentLoop([{ role: "user", content: "Clean REC-2", provenance: "trusted_user" }], {
      model: "gpt-test",
      systemPrompt: "Test",
      provider,
      tools: [deleteTool],
    });
    assert.equal(sideEffects, 0);
    assert.equal(rFilter.stopReason, "error");
    assert.ok(
      rFilter.messages.some(
        (m) => m.role === "tool" && m.toolCallId === "call-cf-1" && m.content.includes("[ABNORMAL_MODEL_FINISH]")
      )
    );

    // Case 3: unknown/error + tool_calls -> 0 executions, paired [ABNORMAL_MODEL_FINISH], stopReason="error"
    const rErr = await runAgentLoop([{ role: "user", content: "Clean REC-3", provenance: "trusted_user" }], {
      model: "gpt-test",
      systemPrompt: "Test",
      provider,
      tools: [deleteTool],
    });
    assert.equal(sideEffects, 0);
    assert.equal(rErr.stopReason, "error");
    assert.ok(
      rErr.messages.some(
        (m) => m.role === "tool" && m.toolCallId === "call-err-1" && m.content.includes("[ABNORMAL_MODEL_FINISH]")
      )
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("P0-2: JsonlEventStore serializes concurrent multi-instance appends with zero duplicate seq and rejects non-monotonic logs", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "astra-p0-2-"));
  try {
    const storeA = new JsonlEventStore(dir);
    const storeB = new JsonlEventStore(dir);
    const sessionId = "concurrent-session";

    const tasks = [];
    for (let i = 0; i < 30; i++) {
      tasks.push(
        storeA.append({ type: "step_started", sessionId, step: i + 1, timestamp: 1000 + i }),
        storeB.append({ type: "step_started", sessionId, step: i + 101, timestamp: 2000 + i })
      );
    }
    const envelopes = await Promise.all(tasks);
    const seqs = envelopes.map((e) => e.seq).sort((a, b) => a - b);
    assert.equal(seqs.length, 60);
    for (let i = 0; i < 60; i++) {
      assert.equal(seqs[i], i + 1);
    }

    const onDisk = await new JsonlEventStore(dir).readAll(sessionId);
    assert.equal(onDisk.length, 60);
    assert.deepEqual(
      onDisk.map((e) => e.seq),
      seqs
    );

    // Non-monotonic seq (duplicate seq=1) MUST be rejected loudly rather than silently accepted
    const badSession = "non-monotonic-sess";
    const badFile = path.join(dir, `v2.${Buffer.from(badSession, "utf8").toString("hex")}.events.jsonl`);
    await appendFile(
      badFile,
      JSON.stringify({ seq: 1, event: { type: "run_started", sessionId: badSession, timestamp: 1, model: "m" } }) +
        "\n" +
        JSON.stringify({ seq: 1, event: { type: "run_started", sessionId: badSession, timestamp: 2, model: "m" } }) +
        "\n",
      "utf8"
    );
    await assert.rejects(() => new JsonlEventStore(dir).readAll(badSession), /Corrupt event log/);

    // Real two-OS-process live-lock survival (> staleLockMs even during a frozen event loop)
    // AND dead-PID lock reclamation test!
    const distRuntimeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/runtime");
    const eventStoreMod = path.join(distRuntimeDir, "event-store.js");
    const durableMod = path.join(distRuntimeDir, "durable-runner.js");
    const fileLockMod = path.join(distRuntimeDir, "file-lock.js");
    const procDir = await mkdtemp(path.join(os.tmpdir(), "astra-p0-2-proc-"));
    try {
      const lockOpts = { staleLockMs: 250, lockTimeoutMs: 6000, heartbeatIntervalMs: 80 };
      const runChild = (script: string): Promise<{ code: number; stdout: string; stderr: string }> =>
        new Promise((resolve, reject) => {
          const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (d) => (stdout += d.toString()));
          child.stderr.on("data", (d) => (stderr += d.toString()));
          child.on("error", reject);
          child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
        });

      const procScriptA = `
        import { writeFile } from "node:fs/promises";
        import { withCrossProcessFileLock } from ${JSON.stringify(fileLockMod)};
        import { JsonlEventStore } from ${JSON.stringify(eventStoreMod)};
        import { executeIdempotentEffect, FileCheckpointStore } from ${JSON.stringify(durableMod)};
        const dir = ${JSON.stringify(procDir)};
        const opts = ${JSON.stringify(lockOpts)};
        const evStore = new JsonlEventStore(dir, opts);
        const cpStore = new FileCheckpointStore(dir, opts);
        const cp = { sessionId: "proc-sess", status: "running", messages: [], completedEffects: {}, updatedAt: new Date().toISOString() };
        const res = await executeIdempotentEffect(cpStore, cp, "proc-key-1", async () => {
          await writeFile(dir + "/a-acquired", "1");
          // Synchronously block event loop for 650ms (> 2.5x staleLockMs=250ms) so even heartbeat
          // timers cannot fire; Process B MUST still detect our live PID and wait!
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 650);
          await evStore.append({ type: "step_started", sessionId: "proc-sess", step: 1, timestamp: 1 });
          return { output: "from-A", isError: false };
        });
        console.log(JSON.stringify({ who: "A", replayed: res.replayed, output: res.result.output }));
      `;
      const procScriptB = `
        import { access } from "node:fs/promises";
        import { JsonlEventStore } from ${JSON.stringify(eventStoreMod)};
        import { executeIdempotentEffect, FileCheckpointStore } from ${JSON.stringify(durableMod)};
        const dir = ${JSON.stringify(procDir)};
        const opts = ${JSON.stringify(lockOpts)};
        while (true) {
          try { await access(dir + "/a-acquired"); break; } catch { await new Promise((r) => setTimeout(r, 10)); }
        }
        // Enter after staleLockMs (250ms) has elapsed while Process A is still holding the lock!
        await new Promise((r) => setTimeout(r, 320));
        const evStore = new JsonlEventStore(dir, opts);
        const cpStore = new FileCheckpointStore(dir, opts);
        const cp = { sessionId: "proc-sess", status: "running", messages: [], completedEffects: {}, updatedAt: new Date().toISOString() };
        const res = await executeIdempotentEffect(cpStore, cp, "proc-key-1", async () => {
          return { output: "DUPLICATE-FROM-B", isError: false };
        });
        await evStore.append({ type: "step_started", sessionId: "proc-sess", step: 2, timestamp: 2 });
        console.log(JSON.stringify({ who: "B", replayed: res.replayed, output: res.result.output }));
      `;

      const [resA, resB] = await Promise.all([runChild(procScriptA), runChild(procScriptB)]);
      assert.equal(resA.code, 0, `Child A failed: ${resA.stderr}`);
      assert.equal(resB.code, 0, `Child B failed: ${resB.stderr}`);
      const outA = JSON.parse(resA.stdout.trim()) as { replayed: boolean; output: string };
      const outB = JSON.parse(resB.stdout.trim()) as { replayed: boolean; output: string };
      assert.equal(outA.replayed, false);
      assert.equal(outA.output, "from-A");
      assert.equal(outB.replayed, true);
      assert.equal(outB.output, "from-A");

      const procEvents = await new JsonlEventStore(procDir, lockOpts).readAll("proc-sess");
      assert.deepEqual(
        procEvents.map((e) => e.seq),
        [1, 2]
      );

      // Dead-PID lock reclamation in Lamport Bakery directory: simulate dead ticket & dead choosing
      const deadSess = "dead-lock-sess";
      const deadLockDir = path.join(
        procDir,
        `v2.${Buffer.from(deadSess, "utf8").toString("hex")}.events.jsonl.lock.d`
      );
      await mkdir(deadLockDir, { recursive: true });
      await writeFile(
        path.join(deadLockDir, "000000000001.999999.dead-ticket-uuid.ticket"),
        JSON.stringify({ pid: 999_999, host: os.hostname(), token: "dead-ticket-uuid", createdAt: Date.now() }),
        "utf8"
      );
      await writeFile(
        path.join(deadLockDir, "choosing.999998.dead-choosing-uuid"),
        JSON.stringify({ pid: 999_998, host: os.hostname(), token: "dead-choosing-uuid", createdAt: Date.now() }),
        "utf8"
      );
      const recoveredEnv = await new JsonlEventStore(procDir, lockOpts).append({
        type: "run_started",
        sessionId: deadSess,
        timestamp: 42,
        model: "m",
      });
      assert.equal(recoveredEnv.seq, 1);

      // Two real OS processes contending simultaneously over a dead-ticket directory MUST NEVER overlap
      const raceLockPath = path.join(procDir, "bakery-race.lock");
      const raceDir = `${raceLockPath}.d`;
      await mkdir(raceDir, { recursive: true });
      await writeFile(
        path.join(raceDir, "000000000001.999997.dead-race-uuid.ticket"),
        JSON.stringify({ pid: 999_997, host: os.hostname(), token: "dead-race-uuid", createdAt: Date.now() }),
        "utf8"
      );
      const raceWorker = (id: string) => `
        import { readFile, writeFile, unlink } from "node:fs/promises";
        import { withCrossProcessFileLock } from ${JSON.stringify(fileLockMod)};
        const lockPath = ${JSON.stringify(raceLockPath)};
        const activeMarker = ${JSON.stringify(path.join(procDir, "active-holder"))};
        const opts = ${JSON.stringify(lockOpts)};
        await withCrossProcessFileLock(lockPath, "race-test", async () => {
          let existing = null;
          try { existing = await readFile(activeMarker, "utf8"); } catch {}
          if (existing) throw new Error("OVERLAP_DETECTED with " + existing);
          await writeFile(activeMarker, ${JSON.stringify(id)}, "utf8");
          await new Promise((r) => setTimeout(r, 150));
          await unlink(activeMarker);
        }, opts);
        console.log(${JSON.stringify(id)});
      `;
      const [w1, w2] = await Promise.all([runChild(raceWorker("W1")), runChild(raceWorker("W2"))]);
      assert.equal(w1.code, 0, `W1 overlap/error: ${w1.stderr}`);
      assert.equal(w2.code, 0, `W2 overlap/error: ${w2.stderr}`);
    } finally {
      await rm(procDir, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("P0-3: executeIdempotentEffect deduplicates across sessions, allows retry after isError, and reconciles post-crash pending intent", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "astra-p0-3-"));
  try {
    const store = new FileCheckpointStore(dir);
    const cpA: SessionCheckpoint = {
      sessionId: "sess-A",
      status: "running",
      messages: [],
      completedEffects: {},
      updatedAt: new Date().toISOString(),
    };
    const cpB: SessionCheckpoint = {
      sessionId: "sess-B",
      status: "running",
      messages: [],
      completedEffects: {},
      updatedAt: new Date().toISOString(),
    };
    await store.save(cpA);
    await store.save(cpB);

    // 1. Cross-session business key deduplication
    let paymentCount = 0;
    const first = await executeIdempotentEffect(
      store,
      cpA,
      "refund-req:REQ-9042",
      async () => {
        paymentCount++;
        return { output: '{"refundId":"rf_9042","status":"succeeded"}', isError: false };
      },
      { tenantId: "tenant-acme" }
    );
    assert.equal(first.replayed, false);
    assert.equal(paymentCount, 1);

    const crossSessionReplay = await executeIdempotentEffect(
      store,
      cpB,
      "refund-req:REQ-9042",
      async () => {
        paymentCount++;
        return { output: "DUPLICATE_BUG", isError: false };
      },
      { tenantId: "tenant-acme" }
    );
    assert.equal(crossSessionReplay.replayed, true);
    assert.equal(crossSessionReplay.result.output, '{"refundId":"rf_9042","status":"succeeded"}');
    assert.equal(paymentCount, 1);

    // 2. Transient `isError: true` MUST NOT be cached permanently; subsequent retry succeeds
    let transientAttempts = 0;
    const failed = await executeIdempotentEffect(
      store,
      cpA,
      "refund-req:REQ-TRANSIENT",
      async () => {
        transientAttempts++;
        return { output: "[GATEWAY_503] Temporary payment gateway outage", isError: true };
      },
      { tenantId: "tenant-acme" }
    );
    assert.equal(failed.replayed, false);
    assert.equal(failed.result.isError, true);
    assert.equal((await store.load("sess-A"))?.completedEffects["refund-req:REQ-TRANSIENT"], undefined);

    const retried = await executeIdempotentEffect(
      store,
      cpA,
      "refund-req:REQ-TRANSIENT",
      async () => {
        transientAttempts++;
        return { output: '{"refundId":"rf_transient_ok"}', isError: false };
      },
      { tenantId: "tenant-acme" }
    );
    assert.equal(transientAttempts, 2);
    assert.equal(retried.replayed, false);
    assert.equal(retried.result.isError, false);

    // 3. Simulated crash AFTER remote payment succeeded -> leaves "pending" intent on disk
    let remoteRefundExecutions = 0;
    await assert.rejects(
      () =>
        executeIdempotentEffect(
          store,
          cpA,
          "refund-req:REQ-CRASH",
          async () => {
            remoteRefundExecutions++;
            throw new Error("Simulated process crash after remote charge succeeded");
          },
          { tenantId: "tenant-acme" }
        ),
      /Simulated process crash/
    );
    assert.equal(remoteRefundExecutions, 1);

    // Retrying WITHOUT reconcile() fails closed instead of double-charging
    await assert.rejects(
      () =>
        executeIdempotentEffect(
          store,
          cpB,
          "refund-req:REQ-CRASH",
          async () => {
            remoteRefundExecutions++;
            return { output: "DOUBLE_CHARGE", isError: false };
          },
          { tenantId: "tenant-acme" }
        ),
      /unresolved "pending" intent/
    );
    assert.equal(remoteRefundExecutions, 1);

    // Retrying WITH a failing/indeterminate reconcile() (`isError: true`) MUST keep "pending"
    // intact and NEVER re-execute effectFn()!
    await assert.rejects(
      () =>
        executeIdempotentEffect(
          store,
          cpB,
          "refund-req:REQ-CRASH",
          async () => {
            remoteRefundExecutions++;
            return { output: "DOUBLE_CHARGE_ON_RECONCILE_ERROR", isError: false };
          },
          {
            tenantId: "tenant-acme",
            reconcile: async () => ({ output: "gateway timeout", isError: true }),
          }
        ),
      /Reconciliation failed/
    );
    assert.equal(remoteRefundExecutions, 1);

    // Retrying WITH a healthy reconcile() adopts remote receipt with ZERO second execution
    const reconciled = await executeIdempotentEffect(
      store,
      cpB,
      "refund-req:REQ-CRASH",
      async () => {
        remoteRefundExecutions++;
        return { output: "DOUBLE_CHARGE", isError: false };
      },
      {
        tenantId: "tenant-acme",
        reconcile: async () => ({ output: '{"refundId":"rf_crash_adopted"}', isError: false }),
      }
    );
    assert.equal(remoteRefundExecutions, 1);
    assert.equal(reconciled.replayed, true);
    assert.equal(reconciled.reconciled, true);
    assert.equal(reconciled.result.output, '{"refundId":"rf_crash_adopted"}');

    // 4. Cross-tenant delimiter collision guard: ("foo", "bar::k") vs ("foo::bar", "k") MUST be disjoint
    const delimA = await executeIdempotentEffect(
      store,
      cpA,
      "bar::k",
      async () => ({ output: "receipt-foo", isError: false }),
      { tenantId: "foo" }
    );
    const delimB = await executeIdempotentEffect(
      store,
      cpB,
      "k",
      async () => ({ output: "receipt-foo-bar", isError: false }),
      { tenantId: "foo::bar" }
    );
    assert.equal(delimA.replayed, false);
    assert.equal(delimA.result.output, "receipt-foo");
    assert.equal(delimB.replayed, false);
    assert.equal(delimB.result.output, "receipt-foo-bar");

    // 5. Same session switching tenant MUST NOT replay prior tenant's receipt via checkpoint fallback
    const sameSessT1 = await executeIdempotentEffect(
      store,
      cpA,
      "shared-order-key",
      async () => ({ output: "tenant-1-receipt", isError: false }),
      { tenantId: "tenant-1" }
    );
    const sameSessT2 = await executeIdempotentEffect(
      store,
      cpA,
      "shared-order-key",
      async () => ({ output: "tenant-2-receipt", isError: false }),
      { tenantId: "tenant-2" }
    );
    assert.equal(sameSessT1.replayed, false);
    assert.equal(sameSessT1.result.output, "tenant-1-receipt");
    assert.equal(sameSessT1.checkpoint.completedEffects["shared-order-key"]?.output, "tenant-1-receipt");
    assert.equal(sameSessT2.replayed, false);
    assert.equal(sameSessT2.result.output, "tenant-2-receipt");
    assert.equal(sameSessT2.checkpoint.completedEffects["shared-order-key"]?.output, "tenant-2-receipt");

    // 6. Legacy `13b03e6` `v2.effect.<sha256(tenantId::key)>.json` "pending" record MUST still
    //    enforce reconciliation (never silently skip!) AND reject cross-tenant delimiter collisions!
    const legacyPendingHash = createHash("sha256").update("tenant-acme::refund-req:LEGACY-V2-PEND").digest("hex");
    await writeFile(
      path.join(dir, `v2.effect.${legacyPendingHash}.json`),
      JSON.stringify({
        tenantId: "tenant-acme",
        idempotencyKey: "refund-req:LEGACY-V2-PEND",
        sessionId: "sess-old",
        status: "pending",
        updatedAt: new Date().toISOString(),
      }),
      "utf8"
    );
    let legacyV2Runs = 0;
    await assert.rejects(
      () =>
        executeIdempotentEffect(
          store,
          cpA,
          "refund-req:LEGACY-V2-PEND",
          async () => {
            legacyV2Runs++;
            return { output: "SKIPPED_RECONCILE_BUG", isError: false };
          },
          { tenantId: "tenant-acme" }
        ),
      /unresolved "pending" intent/
    );
    assert.equal(legacyV2Runs, 0);

    const migratedLegacy = await executeIdempotentEffect(
      store,
      cpB,
      "refund-req:LEGACY-V2-PEND",
      async () => {
        legacyV2Runs++;
        return { output: "SKIPPED_RECONCILE_BUG", isError: false };
      },
      {
        tenantId: "tenant-acme",
        reconcile: async () => ({ output: "adopted-from-v2-pending", isError: false }),
      }
    );
    assert.equal(legacyV2Runs, 0);
    assert.equal(migratedLegacy.reconciled, true);
    assert.equal(migratedLegacy.result.output, "adopted-from-v2-pending");

    // Delimiter-colliding legacy v2 file belonging to ("foo", "bar::legacy") MUST NOT match ("foo::bar", "legacy")
    const legacyDelimHash = createHash("sha256").update("foo::bar::legacy").digest("hex");
    await writeFile(
      path.join(dir, `v2.effect.${legacyDelimHash}.json`),
      JSON.stringify({
        tenantId: "foo",
        idempotencyKey: "bar::legacy",
        sessionId: "sess-foo",
        status: "succeeded",
        result: { output: "foo-secret-receipt", isError: false },
        updatedAt: new Date().toISOString(),
      }),
      "utf8"
    );
    const otherTenantOnLegacyHash = await executeIdempotentEffect(
      store,
      cpB,
      "legacy",
      async () => ({ output: "foo-bar-fresh", isError: false }),
      { tenantId: "foo::bar" }
    );
    assert.equal(otherTenantOnLegacyHash.replayed, false);
    assert.equal(otherTenantOnLegacyHash.result.output, "foo-bar-fresh");

    // 7. Prototype-property keys ("constructor", "toString") MUST execute normally, NEVER replay Object.prototype!
    for (const protoKey of ["constructor", "toString"] as const) {
      let protoRuns = 0;
      const protoRes = await executeIdempotentEffect(store, cpA, protoKey, async () => {
        protoRuns++;
        return { output: `ran-${protoKey}`, isError: false };
      });
      assert.equal(protoRuns, 1);
      assert.equal(protoRes.replayed, false);
      assert.equal(protoRes.result.output, `ran-${protoKey}`);
    }

    // 8. Legacy untagged checkpoint containing tenant A's receipt + default's pending v2.effect:
    //    default recovery MUST run reconcile() and NEVER replay tenant A's receipt!
    const sharedMixSess = "sess-legacy-mix";
    const mixKey = "refund-req:MIX-PEND";
    const mixCp: SessionCheckpoint = {
      sessionId: sharedMixSess,
      status: "running",
      messages: [{ role: "user", content: "secret-tenant-A-msg", provenance: "trusted_user" }],
      pendingReason: "tenant-A-pending-reason",
      completedEffects: { [mixKey]: { output: "tenant-A-secret-receipt" } },
      updatedAt: new Date().toISOString(),
    };
    await store.save(mixCp);
    const tenantAHash = createHash("sha256").update(`tenant-A::${mixKey}`).digest("hex");
    await writeFile(
      path.join(dir, `v2.effect.${tenantAHash}.json`),
      JSON.stringify({
        tenantId: "tenant-A",
        idempotencyKey: mixKey,
        sessionId: sharedMixSess,
        status: "succeeded",
        result: { output: "tenant-A-secret-receipt" },
        updatedAt: new Date().toISOString(),
      }),
      "utf8"
    );
    const defaultPendingHash = createHash("sha256").update(`default::${mixKey}`).digest("hex");
    await writeFile(
      path.join(dir, `v2.effect.${defaultPendingHash}.json`),
      JSON.stringify({
        tenantId: "default",
        idempotencyKey: mixKey,
        sessionId: sharedMixSess,
        status: "pending",
        updatedAt: new Date().toISOString(),
      }),
      "utf8"
    );
    let defaultReconcileCalls = 0;
    const defaultRec = await executeIdempotentEffect(
      store,
      mixCp,
      mixKey,
      async () => ({ output: "SHOULD_NOT_RUN" }),
      {
        tenantId: "default",
        reconcile: async () => {
          defaultReconcileCalls++;
          return { output: "default-reconciled-ok", isError: false };
        },
      }
    );
    assert.equal(defaultReconcileCalls, 1);
    assert.equal(defaultRec.reconciled, true);
    assert.equal(defaultRec.result.output, "default-reconciled-ok");
    // Untagged legacy checkpoint tainted by tenant A MUST NOT leak A's messages/pendingReason/pendingToolCall!
    assert.deepEqual(defaultRec.checkpoint.messages, []);
    assert.equal(defaultRec.checkpoint.pendingReason, undefined);
    assert.equal(defaultRec.checkpoint.pendingToolCall, undefined);
    assert.equal(defaultRec.checkpoint.completedEffects[mixKey]?.output, "default-reconciled-ok");

    // 8b. Reconcile returning null + retry returning isError:true on tainted legacy checkpoint MUST NOT leak tenant A's receipt
    const mixKey2 = "refund-req:MIX-PEND-ERR";
    const mixCp2: SessionCheckpoint = {
      sessionId: "sess-legacy-mix-2",
      status: "waiting_human_approval",
      messages: [{ role: "user", content: "secret-A-2", provenance: "trusted_user" }],
      pendingReason: "reason-A-2",
      pendingToolCall: { id: "tc-A", name: "refund", arguments: {} },
      completedEffects: { [mixKey2]: { output: "tenant-A-receipt-2" } },
      updatedAt: new Date().toISOString(),
    };
    await store.save(mixCp2);
    await writeFile(
      path.join(dir, `v2.effect.${createHash("sha256").update(`tenant-A::${mixKey2}`).digest("hex")}.json`),
      JSON.stringify({
        tenantId: "tenant-A",
        idempotencyKey: mixKey2,
        sessionId: mixCp2.sessionId,
        status: "succeeded",
        result: { output: "tenant-A-receipt-2" },
        updatedAt: new Date().toISOString(),
      }),
      "utf8"
    );
    await writeFile(
      path.join(dir, `v2.effect.${createHash("sha256").update(`default::${mixKey2}`).digest("hex")}.json`),
      JSON.stringify({
        tenantId: "default",
        idempotencyKey: mixKey2,
        sessionId: mixCp2.sessionId,
        status: "pending",
        updatedAt: new Date().toISOString(),
      }),
      "utf8"
    );
    const defaultRetryErr = await executeIdempotentEffect(
      store,
      mixCp2,
      mixKey2,
      async () => ({ output: "retry-failed", isError: true }),
      { tenantId: "default", reconcile: async () => null }
    );
    assert.equal(defaultRetryErr.result.isError, true);
    assert.deepEqual(defaultRetryErr.checkpoint.completedEffects, {});
    assert.deepEqual(defaultRetryErr.checkpoint.messages, []);
    assert.equal(defaultRetryErr.checkpoint.pendingReason, undefined);
    assert.equal(defaultRetryErr.checkpoint.pendingToolCall, undefined);

    // 8c. Legacy cross-session replay: tenant A succeeded in S1 (ledger records S1) and mirrored into S2;
    //     default running the same key in S2 MUST NOT replay A's receipt!
    const crossKey = "refund-req:CROSS-S1-S2";
    const cpS2Untagged: SessionCheckpoint = {
      sessionId: "sess-legacy-S2",
      status: "running",
      messages: [],
      completedEffects: { [crossKey]: { output: "tenant-A-S1-receipt" } },
      updatedAt: new Date().toISOString(),
    };
    await store.save(cpS2Untagged);
    await writeFile(
      path.join(dir, `v2.effect.${createHash("sha256").update(`tenant-A::${crossKey}`).digest("hex")}.json`),
      JSON.stringify({
        tenantId: "tenant-A",
        idempotencyKey: crossKey,
        sessionId: "sess-legacy-S1",
        status: "succeeded",
        result: { output: "tenant-A-S1-receipt" },
        updatedAt: new Date().toISOString(),
      }),
      "utf8"
    );
    let defaultS2Runs = 0;
    const defaultS2Res = await executeIdempotentEffect(
      store,
      cpS2Untagged,
      crossKey,
      async () => {
        defaultS2Runs++;
        return { output: "default-S2-fresh", isError: false };
      },
      { tenantId: "default" }
    );
    assert.equal(defaultS2Runs, 1);
    assert.equal(defaultS2Res.replayed, false);
    assert.equal(defaultS2Res.result.output, "default-S2-fresh");

    // 8d. Same-tenant fallback history preservation when no disk checkpoint exists and a second key fails (`isError: true`)
    const memOnlyCp: SessionCheckpoint = {
      sessionId: "sess-no-disk-yet",
      tenantId: "tenant-mem",
      status: "running",
      messages: [{ role: "user", content: "mem-user", provenance: "trusted_user" }],
      completedEffects: { first: { output: "first-cached-receipt" } },
      updatedAt: new Date().toISOString(),
    };
    const secondErr = await executeIdempotentEffect(
      store,
      memOnlyCp,
      "second",
      async () => ({ output: "second-transient-error", isError: true }),
      { tenantId: "tenant-mem" }
    );
    assert.equal(secondErr.result.isError, true);
    assert.equal(secondErr.checkpoint.completedEffects.first?.output, "first-cached-receipt");
    let firstReRuns = 0;
    const firstAfterErr = await executeIdempotentEffect(
      store,
      secondErr.checkpoint,
      "first",
      async () => {
        firstReRuns++;
        return { output: "SHOULD_NOT_RERUN", isError: false };
      },
      { tenantId: "tenant-mem" }
    );
    assert.equal(firstReRuns, 0);
    assert.equal(firstAfterErr.replayed, true);
    assert.equal(firstAfterErr.result.output, "first-cached-receipt");

    // 8e. Pre-replay untagged snapshot of a tainted session + follow-up `first` key MUST NEVER leak A's data!
    const leakSess = "sess-pre-replay-taint";
    const leakKey = "refund-req:PRE-REPLAY-K";
    const diskTaintedS2: SessionCheckpoint = {
      sessionId: leakSess,
      status: "waiting_human_approval",
      messages: [{ role: "user", content: "LEAK_A_MSG", provenance: "trusted_user" }],
      pendingReason: "LEAK_A_REASON",
      pendingToolCall: { id: "tc-leak-A", name: "refund", arguments: {} },
      completedEffects: {
        first: { output: "tainted-legacy-first" },
        [leakKey]: { output: "tenant-A-receipt-S1" },
      },
      updatedAt: new Date().toISOString(),
    };
    await store.save(diskTaintedS2);
    // Tenant A succeeded in S1 and mirrored into S2; default has pending for leakKey
    await writeFile(
      path.join(dir, `v2.effect.${createHash("sha256").update(`tenant-A::${leakKey}`).digest("hex")}.json`),
      JSON.stringify({
        tenantId: "tenant-A",
        idempotencyKey: leakKey,
        sessionId: "sess-S1-origin",
        status: "succeeded",
        result: { output: "tenant-A-receipt-S1" },
        updatedAt: new Date().toISOString(),
      }),
      "utf8"
    );
    await writeFile(
      path.join(dir, `v2.effect.${createHash("sha256").update(`default::${leakKey}`).digest("hex")}.json`),
      JSON.stringify({
        tenantId: "default",
        idempotencyKey: leakKey,
        sessionId: leakSess,
        status: "pending",
        updatedAt: new Date().toISOString(),
      }),
      "utf8"
    );
    // Pass a PRE-REPLAY untagged snapshot of S2 (no completedEffects[leakKey] yet, but still carrying A's approval data)
    const preReplayUntaggedSnap: SessionCheckpoint = {
      sessionId: leakSess,
      status: "waiting_human_approval",
      messages: [{ role: "user", content: "LEAK_A_MSG", provenance: "trusted_user" }],
      pendingReason: "LEAK_A_REASON",
      pendingToolCall: { id: "tc-leak-A", name: "refund", arguments: {} },
      completedEffects: {},
      updatedAt: new Date().toISOString(),
    };
    const recPreSnap = await executeIdempotentEffect(
      store,
      preReplayUntaggedSnap,
      leakKey,
      async () => ({ output: "SHOULD_NOT_RUN" }),
      { tenantId: "default", reconcile: async () => ({ output: "default-rec-clean", isError: false }) }
    );
    assert.deepEqual(recPreSnap.checkpoint.messages, []);
    assert.equal(recPreSnap.checkpoint.pendingReason, undefined);
    assert.equal(recPreSnap.checkpoint.pendingToolCall, undefined);
    assert.equal(recPreSnap.checkpoint.completedEffects[leakKey]?.output, "default-rec-clean");

    // Follow-up execution of `first` using clean returned checkpoint MUST NOT replay/return tainted diskTaintedS2!
    const followUpFirst = await executeIdempotentEffect(
      store,
      recPreSnap.checkpoint,
      "first",
      async () => ({ output: "default-fresh-first", isError: false }),
      { tenantId: "default" }
    );
    assert.equal(followUpFirst.replayed, false);
    assert.equal(followUpFirst.result.output, "default-fresh-first");
    assert.deepEqual(followUpFirst.checkpoint.messages, []);
    assert.equal(followUpFirst.checkpoint.pendingReason, undefined);
    assert.equal(followUpFirst.checkpoint.pendingToolCall, undefined);
    assert.equal(followUpFirst.checkpoint.completedEffects[leakKey]?.output, "default-rec-clean");
    assert.equal(followUpFirst.checkpoint.completedEffects.first?.output, "default-fresh-first");

    // Same pre-replay untagged snapshot on null reconcile + isError retry MUST also strip A's approval data!
    const leakKeyErr = "refund-req:PRE-REPLAY-ERR";
    await writeFile(
      path.join(dir, `v2.effect.${createHash("sha256").update(`default::${leakKeyErr}`).digest("hex")}.json`),
      JSON.stringify({
        tenantId: "default",
        idempotencyKey: leakKeyErr,
        sessionId: leakSess,
        status: "pending",
        updatedAt: new Date().toISOString(),
      }),
      "utf8"
    );
    const errPreSnap = await executeIdempotentEffect(
      store,
      preReplayUntaggedSnap,
      leakKeyErr,
      async () => ({ output: "retry-err", isError: true }),
      { tenantId: "default", reconcile: async () => null }
    );
    assert.deepEqual(errPreSnap.checkpoint.messages, []);
    assert.equal(errPreSnap.checkpoint.pendingReason, undefined);
    assert.equal(errPreSnap.checkpoint.pendingToolCall, undefined);
    assert.deepEqual(errPreSnap.checkpoint.completedEffects, {});

    // 9. Cross-tenant isolation on BOTH isError and success branches:
    //    Tenant B on Tenant A's session MUST NEVER receive A's tenantId, messages, pendingReason, or completedEffects!
    const isoSess = "sess-tenant-iso";
    const cpTenantA: SessionCheckpoint = {
      sessionId: isoSess,
      tenantId: "tenant-A",
      status: "waiting_human_approval",
      messages: [{ role: "user", content: "CONFIDENTIAL_A", provenance: "trusted_user" }],
      pendingReason: "SECRET_REASON_A",
      completedEffects: {},
      updatedAt: new Date().toISOString(),
    };
    await store.save(cpTenantA);
    await executeIdempotentEffect(
      store,
      cpTenantA,
      "iso-key",
      async () => ({ output: "receipt-A", isError: false }),
      { tenantId: "tenant-A" }
    );

    const cpBFallback: SessionCheckpoint = {
      sessionId: isoSess,
      tenantId: "tenant-B",
      status: "running",
      messages: [],
      completedEffects: {},
      updatedAt: new Date().toISOString(),
    };
    const bErr = await executeIdempotentEffect(
      store,
      cpBFallback,
      "iso-key",
      async () => ({ output: "transient-B", isError: true }),
      { tenantId: "tenant-B" }
    );
    assert.equal(bErr.checkpoint.tenantId, "tenant-B");
    assert.deepEqual(bErr.checkpoint.completedEffects, {});
    assert.deepEqual(bErr.checkpoint.messages, []);
    assert.equal(bErr.checkpoint.pendingReason, undefined);

    const bOk = await executeIdempotentEffect(
      store,
      cpBFallback,
      "iso-key",
      async () => ({ output: "receipt-B", isError: false }),
      { tenantId: "tenant-B" }
    );
    assert.equal(bOk.checkpoint.tenantId, "tenant-B");
    assert.equal(bOk.checkpoint.completedEffects["iso-key"]?.output, "receipt-B");
    assert.deepEqual(bOk.checkpoint.messages, []);
    assert.equal(bOk.checkpoint.pendingReason, undefined);

    // 10. Mixed-version guard: active live legacy v2.effect.*.lock MUST fail closed
    const liveLegacyLockHash = createHash("sha256").update("default::live-legacy-key").digest("hex");
    await writeFile(
      path.join(dir, `v2.effect.${liveLegacyLockHash}.lock`),
      `${process.pid}:legacy-live-token`,
      "utf8"
    );
    await assert.rejects(
      () =>
        executeIdempotentEffect(store, cpA, "live-legacy-key", async () => ({
          output: "SHOULD_NOT_RUN",
          isError: false,
        })),
      /Mixed-version concurrent execution detected/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("P1 #1: NativeModelGateway treats empty, comment-only, ping-only, and OpenAI [DONE]-only SSE streams without message_stop as premature EOF", async () => {
  let primaryMode: "empty" | "comment" | "ping" | "done_only" = "empty";
  const primary = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    if (primaryMode === "comment") {
      res.write(": proxy-keepalive\n\n");
    } else if (primaryMode === "ping") {
      res.write('event: ping\ndata: {"type":"ping"}\n\n');
    } else if (primaryMode === "done_only") {
      res.write("data: [DONE]\n\n");
    }
    res.end();
  });

  const backup = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    res.write(
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":0}}}\n\n'
    );
    res.write(
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\n'
    );
    res.write('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":2}}\n\n');
    res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    res.end();
  });

  await Promise.all([
    new Promise<void>((r) => primary.listen(0, "127.0.0.1", r)),
    new Promise<void>((r) => backup.listen(0, "127.0.0.1", r)),
  ]);
  const pPort = (primary.address() as AddressInfo).port;
  const bPort = (backup.address() as AddressInfo).port;

  const deployments: UpstreamDeployment[] = [
    { id: "primary-eof", protocolFamily: "anthropic", baseUrl: `http://127.0.0.1:${pPort}`, zdrCompliant: true, healthy: true },
    { id: "backup-ok", protocolFamily: "anthropic", baseUrl: `http://127.0.0.1:${bPort}`, zdrCompliant: true, healthy: true },
  ];

  const routerFailover = new StickyAffinityRouter(deployments);
  const gwFailover = new NativeModelGateway({
    router: routerFailover,
    maxFailovers: 1,
    keepaliveIntervalMs: 5000,
  });
  const gwZero = new NativeModelGateway({
    router: new StickyAffinityRouter([deployments[0]!]),
    maxFailovers: 0,
    keepaliveIntervalMs: 5000,
  });

  const { url: failoverUrl } = await gwFailover.listen();
  const { url: zeroUrl } = await gwZero.listen();

  try {
    for (const mode of ["empty", "comment", "ping", "done_only"] as const) {
      primaryMode = mode;
      // Pin session onto primary-eof first so every test iteration hits primary-eof -> failover
      routerFailover.repin({
        affinityKey: `sess-eof-${mode}`,
        protocolFamily: "anthropic",
        requireZdr: true,
        deploymentId: "primary-eof",
      });

      // With failover enabled -> must failover to backup-ok
      const resOk = await fetch(`${failoverUrl}/v1/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          "x-api-key": "k",
          "x-session-id": `sess-eof-${mode}`,
          "x-require-zdr": "true",
        },
        body: JSON.stringify({ model: "claude-test", stream: true }),
      });
      assert.equal(resOk.status, 200);
      assert.equal(resOk.headers.get("x-gateway-deployment"), "backup-ok");
      const text = await resOk.text();
      assert.ok(text.includes("message_stop"));

      // With maxFailovers=0 -> must return 503 with premature_eof_before_message_stop (NEVER silent 200)
      const resErr = await fetch(`${zeroUrl}/v1/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          "x-api-key": "k",
          "x-session-id": `sess-zero-${mode}`,
          "x-require-zdr": "true",
        },
        body: JSON.stringify({ model: "claude-test", stream: true }),
      });
      assert.equal(resErr.status, 503);
      const errBody = (await resErr.json()) as { error?: { type?: string } };
      assert.equal(errBody.error?.type, "premature_eof_before_message_stop");
    }

    const failedAttempts = gwZero.getLedger().filter((a) => a.errorCode === "premature_eof_before_message_stop");
    assert.equal(failedAttempts.length, 4);
    assert.ok(failedAttempts.every((a) => a.committed === false));
  } finally {
    await gwFailover.close();
    await gwZero.close();
    for (const s of [primary, backup]) {
      s.closeAllConnections?.();
      await new Promise<void>((r) => s.close(() => r()));
    }
  }
});

test("P1 #2: AgUiReplayBuffer requires snapshot for fresh clients once initial STATE_SNAPSHOT is evicted", () => {
  const buf = new AgUiReplayBuffer(2);
  buf.push(1, [
    { type: "RUN_STARTED", threadId: "t1", runId: "r1", timestamp: 1 },
    { type: "STATE_SNAPSHOT", snapshot: { pendingApproval: null }, timestamp: 1 },
  ]);
  // Before eviction, fresh client gets full stream starting with RUN_STARTED + STATE_SNAPSHOT
  const before = buf.replayAfter();
  assert.equal(before.requiresSnapshot, false);
  assert.equal(before.frames.length, 2);

  // Evict both initial frames by pushing 2 deltas -> fresh client MUST receive requiresSnapshot: true
  buf.push(2, [{ type: "STATE_DELTA", delta: [{ op: "replace", path: "/pendingApproval", value: { id: "c1" } }], timestamp: 2 }]);
  buf.push(3, [{ type: "STATE_DELTA", delta: [{ op: "replace", path: "/pendingApproval", value: null }], timestamp: 3 }]);
  const afterEvict = buf.replayAfter();
  assert.equal(afterEvict.requiresSnapshot, true);
  assert.deepEqual(afterEvict.frames, []);

  // Once a fresh baseline STATE_SNAPSHOT is pushed back into the window, slice cleanly from it
  buf.push(4, [{ type: "STATE_SNAPSHOT", snapshot: { pendingApproval: null }, timestamp: 4 }]);
  const afterResnapshot = buf.replayAfter();
  assert.equal(afterResnapshot.requiresSnapshot, false);
  assert.equal(afterResnapshot.frames.length, 1);
  assert.equal(afterResnapshot.frames[0]?.event.type, "STATE_SNAPSHOT");
});

test("P1 #5: runAgentLoop totalUsage preserves 5m and 1h cache write TTL split identically to event-bus cost tracker", async () => {
  const pricing = { inputUsd: 1.0, outputUsd: 2.0, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.25, cacheWrite1hMultiplier: 2.0 };
  const bus = new EventBus();
  const busTracker = new SessionCostTracker(pricing, 100);
  busTracker.attach(bus);

  const tool: RegisteredTool = {
    definition: {
      name: "noop",
      description: "Noop",
      parameters: { type: "object", properties: {} },
      sideEffect: "read_only",
    },
    async execute() {
      return { output: "ok", isError: false };
    },
  };

  const provider = new ScriptedModelProvider([
    {
      message: {
        role: "assistant",
        content: "Calling noop",
        toolCalls: [{ id: "c1", name: "noop", arguments: {} }],
      },
      finishReason: "tool_calls",
      // 500k 5m cache write -> $0.625
      usage: { inputTokens: 500_000, outputTokens: 0, cacheWriteTokens: 500_000, cacheWrite5mTokens: 500_000 },
    },
    {
      message: { role: "assistant", content: "Done" },
      finishReason: "stop",
      // 1M 1h cache write -> $2.00
      usage: { inputTokens: 1_000_000, outputTokens: 0, cacheWriteTokens: 1_000_000, cacheWrite1hTokens: 1_000_000 },
    },
  ]);

  const res = await runAgentLoop([{ role: "user", content: "go", provenance: "trusted_user" }], {
    model: "claude-test",
    systemPrompt: "sys",
    provider,
    tools: [tool],
    eventBus: bus,
  });

  const summaryTracker = new SessionCostTracker(pricing, 100);
  summaryTracker.record(res.totalUsage);

  assert.equal(res.totalUsage.cacheWrite5mTokens, 500_000);
  assert.equal(res.totalUsage.cacheWrite1hTokens, 1_000_000);
  assert.equal(busTracker.summary().totalCostUsd, 2.625);
  assert.equal(summaryTracker.summary().totalCostUsd, 2.625);
});

test("P1 #6: MCP 2026-07-28 supports non-ASCII Mcp-Name via Base64 sentinel and validates resources/read & prompts/get", async () => {
  const weatherTool: RegisteredTool = {
    definition: {
      name: "天气",
      description: "Query weather by city",
      parameters: {
        type: "object",
        properties: { city: { type: "string", description: "City" } },
        required: ["city"],
      },
      sideEffect: "read_only",
    },
    async execute(args) {
      return { output: `晴:${args.city}`, isError: false };
    },
  };

  // 1. Real HTTP round-trip with non-ASCII tool name ("天气")
  const server = await startMcpHttpServer({
    serverName: "unicode-mcp",
    serverVersion: "1.0.0",
    tools: [weatherTool],
  });
  try {
    const client = new StatelessMcpHttpClient(server.url);
    const out = await client.callTool("天气", { city: "北京" });
    assert.equal(out.isError, false);
    assert.equal(out.output, "晴:北京");
  } finally {
    await server.close();
  }

  // 2. resources/read and prompts/get enforce Mcp-Name (-32020) before 404/-32601
  const handler = new StatelessMcpHandler("unicode-mcp", "1.0.0", [weatherTool]);
  const baseMeta = { "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION };
  const badRes = await handler.handlePost(
    { jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "file:///a.txt", _meta: baseMeta } },
    { "mcp-protocol-version": MCP_PROTOCOL_VERSION, "mcp-method": "resources/read", "mcp-name": "file:///wrong.txt" }
  );
  assert.equal(badRes.status, 400);
  assert.equal((badRes.body.error as { code: number }).code, -32020);

  const okHeaderRes = await handler.handlePost(
    { jsonrpc: "2.0", id: 2, method: "resources/read", params: { uri: "file:///报告.txt", _meta: baseMeta } },
    {
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      "mcp-method": "resources/read",
      "mcp-name": encodeMcpParamValue("file:///报告.txt"),
    }
  );
  assert.equal(okHeaderRes.status, 404);
  assert.equal((okHeaderRes.body.error as { code: number }).code, -32601);

  const badPrompt = await handler.handlePost(
    { jsonrpc: "2.0", id: 3, method: "prompts/get", params: { name: "daily_brief", _meta: baseMeta } },
    { "mcp-protocol-version": MCP_PROTOCOL_VERSION, "mcp-method": "prompts/get" }
  );
  assert.equal(badPrompt.status, 400);
  assert.equal((badPrompt.body.error as { code: number }).code, -32020);

  // 3. Verify Ch13 raw HTTP/1.1 POST /mcp wire example returns HTTP 200 + resultType:"complete"
  const wsDir = await mkdtemp(path.join(os.tmpdir(), "astra-ch13-wire-"));
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "astra-ch13-state-"));
  const wireServer = await startMcpHttpServer({
    serverName: "hygiene-mcp",
    serverVersion: "1.0.0",
    tools: createWorkspaceHygieneTools({ workspaceRoot: wsDir, stateDir, enableStaging: false }),
  });
  try {
    const wireUrl = new URL(wireServer.url);
    const body =
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28"},"name":"audit_workspace","arguments":{}}}';
    assert.equal(Buffer.byteLength(body, "utf8"), 162);
    const rawHttp =
      `POST /mcp HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${wireUrl.port}\r\n` +
      `Content-Type: application/json\r\n` +
      `Accept: application/json, text/event-stream\r\n` +
      `Content-Length: 162\r\n` +
      `MCP-Protocol-Version: 2026-07-28\r\n` +
      `Mcp-Method: tools/call\r\n` +
      `Mcp-Name: audit_workspace\r\n` +
      `Connection: close\r\n\r\n` +
      body;
    const rawResp = await new Promise<string>((resolve, reject) => {
      const sock = net.createConnection({ host: "127.0.0.1", port: Number(wireUrl.port) }, () => {
        sock.write(rawHttp);
      });
      let acc = "";
      sock.on("data", (c) => (acc += c.toString("utf8")));
      sock.on("end", () => resolve(acc));
      sock.on("error", reject);
    });
    assert.ok(rawResp.startsWith("HTTP/1.1 200 OK"), `Unexpected HTTP response: ${rawResp.slice(0, 200)}`);
    assert.ok(rawResp.includes('"resultType":"complete"'));
  } finally {
    await wireServer.close();
    await rm(wsDir, { recursive: true, force: true });
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("P1 #7: Repeated Tier-2 compaction merges structured handoff state without losing prior failures or offloaded pointers", () => {
  const round1Messages: Message[] = [
    { role: "user", content: "Migrate payments webhook and preserve idempotency.", provenance: "trusted_user" },
    {
      role: "assistant",
      content: "Running tests",
      toolCalls: [{ id: "t1", name: "run_tests", arguments: {} }],
    },
    {
      role: "tool",
      toolCallId: "t1",
      toolName: "run_tests",
      content: "TIMEOUT waiting for stripe-sandbox port 9100",
      isError: true,
      provenance: "tool_output",
    },
    {
      role: "assistant",
      content: "Reading huge trace",
      toolCalls: [{ id: "t2", name: "read_file", arguments: { path: "trace.log" } }],
    },
    {
      role: "tool",
      toolCallId: "t2",
      toolName: "read_file",
      content: "[OFFLOADED] 40000 chars written to /tmp/trace-901.txt",
      offloadedPath: "/tmp/trace-901.txt",
      provenance: "tool_output",
    },
    { role: "assistant", content: "Analyzing root cause." },
    { role: "user", content: "Also check retry backoff.", provenance: "trusted_user" },
    { role: "assistant", content: "Checking retry backoff now." },
  ];

  const pass1 = compactContext(round1Messages, {
    maxContextTokens: 40,
    keepRecentMessages: 2,
    prunedToolPreviewChars: 5000,
  });
  assert.equal(pass1.strategy, "tier2_structured_summary");
  const summary1 = pass1.messages[0]!;
  assert.ok(summary1.compactionSummary);
  assert.ok(summary1.content.includes("TIMEOUT"));
  assert.ok(summary1.content.includes("/tmp/trace-901.txt"));

  // Simulate another wave of turns, then trigger a SECOND Tier-2 compaction
  const round2Messages: Message[] = [
    ...pass1.messages,
    { role: "user", content: "Add unit tests for backoff jitter.", provenance: "trusted_user" },
    {
      role: "assistant",
      content: "Editing file",
      toolCalls: [{ id: "t3", name: "write_file", arguments: { path: "retry.ts" } }],
    },
    {
      role: "tool",
      toolCallId: "t3",
      toolName: "write_file",
      content: "Wrote retry.ts",
      provenance: "tool_output",
    },
    { role: "assistant", content: "Finished editing retry.ts." },
    { role: "user", content: "Verify lint.", provenance: "trusted_user" },
    { role: "assistant", content: "Running lint." },
  ];

  const pass2 = compactContext(round2Messages, {
    maxContextTokens: 40,
    keepRecentMessages: 2,
    prunedToolPreviewChars: 5000,
  });
  assert.equal(pass2.strategy, "tier2_structured_summary");
  const summary2 = pass2.messages[0]!;
  assert.ok(summary2.compactionSummary);
  assert.ok(summary2.compactionSummary.recentFailures.some((f) => f.includes("TIMEOUT")));
  assert.ok(summary2.compactionSummary.offloadedPointers.includes("/tmp/trace-901.txt"));
  assert.ok(summary2.content.includes("TIMEOUT"));
  assert.ok(summary2.content.includes("/tmp/trace-901.txt"));
});

test("P1 #8: GenAiTelemetryCollector records real chat span latency, channel, and model_call_failed HTTP 429 spans", async () => {
  const bus = new EventBus();
  const collector = new GenAiTelemetryCollector({ providerName: "anthropic" });
  collector.attach(bus);

  const slowProvider: ModelProvider = {
    name: "channel-primary-us",
    async generate() {
      await new Promise((r) => setTimeout(r, 20));
      return {
        message: { role: "assistant", content: "ok" },
        finishReason: "stop",
        usage: { inputTokens: 50, outputTokens: 10 },
      };
    },
  };

  const okRes = await runAgentLoop([{ role: "user", content: "hi", provenance: "trusted_user" }], {
    model: "claude-sonnet",
    systemPrompt: "sys",
    provider: slowProvider,
    tools: [],
    eventBus: bus,
  });
  assert.equal(okRes.stopReason, "completed");

  const okChat = collector.spans.find((s) => s.name === "chat claude-sonnet" && s.status === "ok");
  assert.ok(okChat);
  assert.ok((okChat.endTimeMs ?? 0) > okChat.startTimeMs);
  assert.ok(Number(okChat.attributes["agent.chat.duration_ms"]) >= 15);
  assert.equal(okChat.attributes["agent.channel"], "channel-primary-us");

  const failingProvider: ModelProvider = {
    name: "channel-backup-eu",
    async generate() {
      await new Promise((r) => setTimeout(r, 10));
      throw new Error("Provider returned HTTP 429: rate_limit_exceeded");
    },
  };

  const errRes = await runAgentLoop([{ role: "user", content: "hi", provenance: "trusted_user" }], {
    model: "claude-sonnet",
    systemPrompt: "sys",
    provider: failingProvider,
    tools: [],
    eventBus: bus,
  });
  assert.equal(errRes.stopReason, "error");

  // Real OpenAICompatibleProvider against local HTTP server returning 429 & 503
  let nextStatus = 429;
  const errServer = http.createServer((_req, res) => {
    res.writeHead(nextStatus, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `Simulated upstream ${nextStatus}` } }));
  });
  await new Promise<void>((resolve) => errServer.listen(0, "127.0.0.1", resolve));
  const errPort = (errServer.address() as AddressInfo).port;
  try {
    const httpProvider = new OpenAICompatibleProvider({
      baseUrl: `http://127.0.0.1:${errPort}`,
      apiKey: "test-key",
    });

    for (const status of [429, 503] as const) {
      nextStatus = status;
      const httpBus = new EventBus();
      const httpCollector = new GenAiTelemetryCollector({ providerName: "openai" });
      httpCollector.attach(httpBus);
      const r = await runAgentLoop([{ role: "user", content: "hi", provenance: "trusted_user" }], {
        model: "gpt-test",
        systemPrompt: "sys",
        provider: httpProvider,
        tools: [],
        eventBus: httpBus,
      });
      assert.equal(r.stopReason, "error");
      const failedSpan = httpCollector.spans.find((s) => s.name === "chat gpt-test" && s.status === "error");
      assert.ok(failedSpan);
      assert.equal(failedSpan.attributes["http.response.status_code"], status);
      assert.equal(failedSpan.attributes["error.type"], `http_${status}`);
    }
  } finally {
    errServer.closeAllConnections?.();
    await new Promise<void>((resolve) => errServer.close(() => resolve()));
  }
});

test("P1 #12 & minimal starter: PolicyEngine denies expired grants and drifted business state fail-closed; minimal demo completes", async () => {
  const refundDef = {
    name: "execute_refund",
    description: "Issue refund",
    parameters: {
      type: "object" as const,
      properties: { orderId: { type: "string" as const, description: "Order ID" } },
      required: ["orderId"],
    },
    sideEffect: "irreversible" as const,
  };

  // 1. Expired approval grant MUST be denied fail-closed
  const expiredGrant = createApprovalGrant({
    sessionId: "s-hitl",
    callId: "c-1",
    toolName: "execute_refund",
    arguments: { orderId: "ORD-1" },
    approvedBy: "ops@example.com",
    expiresAt: 1_000,
  });
  const expiredHook = createPolicyHook({
    toolDefinitions: [refundDef],
    approvalGrants: [expiredGrant],
    now: () => 2_000,
  });
  const expDecision = await expiredHook.preToolUse!({
    sessionId: "s-hitl",
    step: 1,
    toolCall: { id: "c-1", name: "execute_refund", arguments: { orderId: "ORD-1" } },
    messages: [],
    phase: "execute",
  });
  assert.equal(expDecision.action, "deny");
  assert.ok(expDecision.reason?.includes("expired"));

  // 2. Business state drift since approval MUST be denied fail-closed
  const driftedGrant = createApprovalGrant({
    sessionId: "s-hitl",
    callId: "c-2",
    toolName: "execute_refund",
    arguments: { orderId: "ORD-1" },
    approvedBy: "ops@example.com",
    expectedStateHash: "order:ORD-1:status=eligible:amount=249",
  });
  const driftHook = createPolicyHook({
    toolDefinitions: [refundDef],
    approvalGrants: [driftedGrant],
    getStateHash: () => "order:ORD-1:status=already_refunded:amount=249",
  });
  const driftDecision = await driftHook.preToolUse!({
    sessionId: "s-hitl",
    step: 1,
    toolCall: { id: "c-2", name: "execute_refund", arguments: { orderId: "ORD-1" } },
    messages: [],
    phase: "execute",
  });
  assert.equal(driftDecision.action, "deny");
  assert.ok(driftDecision.reason?.includes("Business state drifted"));

  // 3. Minimal 50-line beginner starter demo completes cleanly
  const minimalOut = await runMinimalDemo();
  assert.equal(minimalOut.steps, 2);
  assert.ok(minimalOut.finalOutput.includes("healthy"));
});
