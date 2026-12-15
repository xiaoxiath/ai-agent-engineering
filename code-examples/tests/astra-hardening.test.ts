import assert from "node:assert/strict";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { compactContext } from "../src/context/compactor.js";
import { runAgentLoop } from "../src/core/agent-loop.js";
import { EventBus } from "../src/core/events.js";
import { OpenAICompatibleProvider, ScriptedModelProvider } from "../src/core/mock-provider.js";
import type { Message, ModelProvider, RegisteredTool } from "../src/core/types.js";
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

    // Retrying WITH reconcile() adopts remote receipt with ZERO second execution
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
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("P1 #1: NativeModelGateway treats empty, comment-only, and ping-only SSE streams without message_stop as premature EOF", async () => {
  let primaryMode: "empty" | "comment" | "ping" = "empty";
  const primary = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    if (primaryMode === "comment") {
      res.write(": proxy-keepalive\n\n");
    } else if (primaryMode === "ping") {
      res.write('event: ping\ndata: {"type":"ping"}\n\n');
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
    for (const mode of ["empty", "comment", "ping"] as const) {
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
    assert.equal(failedAttempts.length, 3);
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

  const errChat = collector.spans.find((s) => s.name === "chat claude-sonnet" && s.status === "error");
  assert.ok(errChat);
  assert.equal(errChat.attributes["http.response.status_code"], 429);
  assert.equal(errChat.attributes["agent.channel"], "channel-backup-eu");
  assert.equal(errChat.attributes["error.type"], "http_429");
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
