import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";
import { runAgentLoop } from "../src/core/agent-loop.js";
import { ScriptedModelProvider } from "../src/core/mock-provider.js";
import { classifyModelError, SteeringQueue } from "../src/core/steering-queue.js";
import type { ModelRequest, RegisteredTool } from "../src/core/types.js";
import {
  NativeModelGateway,
  StickyAffinityRouter,
  type UpstreamDeployment,
} from "../src/gateway/model-gateway.js";
import { normalizeAnthropicUsage, SessionCostTracker } from "../src/observability/cost-tracker.js";
import { AgUiReplayBuffer, createAgUiTranslator, encodeSseFrame } from "../src/protocols/ag-ui-stream.js";

test("Ch02: truncated finishReason='length' with valid-looking write toolCalls executes ZERO tools and emits paired errors", async () => {
  let writeExecutions = 0;
  const writeTool: RegisteredTool = {
    definition: {
      name: "write_file",
      description: "Write file",
      sideEffect: "write_local",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Path" }, content: { type: "string", description: "Body" } },
        required: ["path", "content"],
      },
    },
    async execute() {
      writeExecutions++;
      return { output: "written" };
    },
  };

  const provider = new ScriptedModelProvider([
    {
      message: {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "tc-trunc-1", name: "write_file", arguments: { path: "app.ts", content: "half-" } }],
      },
      finishReason: "length",
      usage: { inputTokens: 100, outputTokens: 50 },
    },
    {
      message: { role: "assistant", content: "Re-issued safely without truncated write." },
      finishReason: "stop",
      usage: { inputTokens: 160, outputTokens: 20 },
    },
  ]);

  const res = await runAgentLoop([{ role: "user", content: "Write app.ts" }], {
    model: "test-model",
    systemPrompt: "sys",
    provider,
    tools: [writeTool],
  });

  assert.equal(writeExecutions, 0, "Truncated tool call MUST NEVER execute");
  assert.equal(res.stopReason, "completed");
  const pairedErr = res.messages.find((m) => m.role === "tool" && m.toolCallId === "tc-trunc-1");
  assert.ok(pairedErr?.isError);
  assert.match(pairedErr.content, /TRUNCATED_TOOL_CALL/);
});

test("Ch02: SteeringQueue injects steer AFTER complete tool batch, supports onTurnEnd Stop-Hook, and drains followUp only at natural stop", async () => {
  const queue = new SteeringQueue({ steeringMode: "one-at-a-time", followUpMode: "all" });
  const observedOrder: string[] = [];
  let stopHookRuns = 0;

  const toolA: RegisteredTool = {
    definition: {
      name: "tool_a",
      description: "A",
      sideEffect: "read_only",
      parameters: { type: "object", properties: {} },
    },
    async execute() {
      observedOrder.push("exec:tool_a");
      // User types a steering correction WHILE tool_a is running; tool_b in the same batch MUST still pair first!
      queue.steer("Steer: switch to JSON output");
      queue.followUp("FollowUp: also summarize in 1 line");
      return { output: "a-ok" };
    },
  };

  const toolB: RegisteredTool = {
    definition: {
      name: "tool_b",
      description: "B",
      sideEffect: "read_only",
      parameters: { type: "object", properties: {} },
    },
    async execute() {
      observedOrder.push("exec:tool_b");
      return { output: "b-ok" };
    },
  };

  const seenRequests: ModelRequest[] = [];
  const provider = new ScriptedModelProvider([
    (req: ModelRequest) => {
      seenRequests.push(req);
      return {
        message: {
          role: "assistant",
          content: "",
          toolCalls: [
            { id: "tc-1", name: "tool_a", arguments: {} },
            { id: "tc-2", name: "tool_b", arguments: {} },
          ],
        },
        finishReason: "tool_calls",
        usage: { inputTokens: 50, outputTokens: 10 },
      };
    },
    (req: ModelRequest) => {
      seenRequests.push(req);
      return {
        message: { role: "assistant", content: "{\"status\":\"draft\"}" },
        finishReason: "stop",
        usage: { inputTokens: 80, outputTokens: 10 },
      };
    },
    (req: ModelRequest) => {
      seenRequests.push(req);
      return {
        message: { role: "assistant", content: "{\"status\":\"verified\"}" },
        finishReason: "stop",
        usage: { inputTokens: 100, outputTokens: 10 },
      };
    },
    (req: ModelRequest) => {
      seenRequests.push(req);
      return {
        message: { role: "assistant", content: "Summary: verified JSON." },
        finishReason: "stop",
        usage: { inputTokens: 120, outputTokens: 10 },
      };
    },
  ]);

  const res = await runAgentLoop([{ role: "user", content: "Start" }], {
    model: "test-model",
    systemPrompt: "sys",
    provider,
    tools: [toolA, toolB],
    steeringQueue: queue,
    hooks: {
      onTurnEnd({ stopHookActive }) {
        stopHookRuns++;
        // Request exactly ONE self-verification pass; honor stopHookActive to prevent infinite loops.
        if (!stopHookActive && stopHookRuns === 1) {
          return {
            action: "continue",
            injectMessage: { role: "user", content: "[STOP_HOOK] Run final verification check." },
          };
        }
        return { action: "end" };
      },
    },
  });

  assert.equal(res.stopReason, "completed");
  assert.deepEqual(observedOrder, ["exec:tool_a", "exec:tool_b"]);
  // Verify tool_use -> tool_result pairing was NEVER split by the steering message:
  const roles = seenRequests[1]!.messages.map((m) => `${m.role}:${m.toolCallId ?? m.content.slice(0, 5)}`);
  assert.deepEqual(roles, ["user:Start", "assistant:", "tool:tc-1", "tool:tc-2", "user:Steer"]);
  // Stop hook ran after turn 2, followUp ran ONLY after Stop hook allowed natural stop:
  assert.equal(seenRequests.length, 4);
  assert.match(seenRequests[2]!.messages.at(-1)!.content, /STOP_HOOK/);
  assert.match(seenRequests[3]!.messages.at(-1)!.content, /FollowUp/);
  assert.equal(res.finalOutput, "Summary: verified JSON.");
});

test("Ch02: mid-batch AbortSignal synthesizes paired [ABORTED] tool results so zero tool_use IDs are orphaned", async () => {
  const ac = new AbortController();
  const slowTool: RegisteredTool = {
    definition: {
      name: "step_tool",
      description: "Step",
      sideEffect: "read_only",
      parameters: { type: "object", properties: {} },
    },
    async execute() {
      ac.abort();
      return { output: "first-done" };
    },
  };

  const provider = new ScriptedModelProvider([
    {
      message: {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "tc-a", name: "step_tool", arguments: {} },
          { id: "tc-b", name: "step_tool", arguments: {} },
        ],
      },
      finishReason: "tool_calls",
      usage: { inputTokens: 40, outputTokens: 10 },
    },
  ]);

  const res = await runAgentLoop([{ role: "user", content: "Run two" }], {
    model: "test-model",
    systemPrompt: "sys",
    provider,
    tools: [slowTool],
    signal: ac.signal,
  });

  assert.equal(res.stopReason, "aborted");
  const toolIds = res.messages.filter((m) => m.role === "tool").map((m) => m.toolCallId);
  assert.deepEqual(toolIds, ["tc-a", "tc-b"], "Both tool calls must have paired tool results");
  const second = res.messages.find((m) => m.toolCallId === "tc-b")!;
  assert.equal(second.isError, true);
  assert.match(second.content, /ABORTED/);
});

test("Ch02/Ch12: classifyModelError separates context overflow from Bedrock rate-limit and spend-limit 429", () => {
  const bedrock429 = classifyModelError({
    status: 429,
    message: "Too many tokens, please wait before trying again.",
    retryAfterHeader: "3",
  });
  assert.equal(bedrock429.category, "rate_limit_retryable");
  assert.equal(bedrock429.triggerCompaction, false);
  assert.equal(bedrock429.retryAfterMs, 3000);

  const spendLimit = classifyModelError({
    status: 429,
    code: "enforced_spend_limit_reached",
    message: "Monthly spend limit reached",
  });
  assert.equal(spendLimit.category, "spend_limit_exhausted");
  assert.equal(spendLimit.retryable, false);

  const overflow = classifyModelError({
    status: 400,
    message: "prompt is too long: 215400 tokens > 200000 maximum",
  });
  assert.equal(overflow.category, "context_overflow");
  assert.equal(overflow.triggerCompaction, true);
});

test("Ch11: SessionCostTracker splits 5m (1.25x) and 1h (2.0x) cache writes accurately", () => {
  const usage = normalizeAnthropicUsage({
    input_tokens: 1_000,
    output_tokens: 500,
    cache_read_input_tokens: 10_000,
    cache_creation: { ephemeral_5m_input_tokens: 2_000, ephemeral_1h_input_tokens: 4_000 },
  });
  assert.equal(usage.inputTokens, 17_000);
  const tracker = new SessionCostTracker({ inputUsd: 3, outputUsd: 15 }, 10);
  const cost = tracker.record(usage);
  // (1000*1 + 10000*0.1 + 2000*1.25 + 4000*2.0)/1e6 * $3 + 500/1e6 * $15 = 12500/1e6*3 + 0.0075 = 0.0375 + 0.0075 = 0.045
  assert.equal(Number(cost.toFixed(6)), 0.045);
});

test("Ch13: AgUiReplayBuffer replays frame-exact Last-Event-ID cursors across multi-frame events", () => {
  const translator = createAgUiTranslator("run-1");
  const buffer = new AgUiReplayBuffer();
  const frames = buffer.push(
    5,
    translator({
      type: "tool_call_completed",
      sessionId: "s-1",
      step: 1,
      timestamp: 1000,
      toolCall: { id: "tc-9", name: "read_file", arguments: {} },
      result: { output: "hello" },
      durationMs: 12,
    })
  );
  assert.equal(frames.length, 2);
  assert.equal(frames[0]!.cursor, "5:0");
  assert.equal(frames[1]!.cursor, "5:1");
  assert.match(encodeSseFrame(frames[0]!.event, frames[0]!.cursor), /^id: 5:0\nevent: TOOL_CALL_END/);

  // Client disconnected right after receiving 5:0 -> reconnects with Last-Event-ID: 5:0
  const replay = buffer.replayAfter("5:0");
  assert.equal(replay.requiresSnapshot, false);
  assert.equal(replay.frames.length, 1);
  assert.equal(replay.frames[0]!.event.type, "TOOL_CALL_RESULT");
  assert.equal(buffer.replayAfter("1:0").requiresSnapshot, true);
});

async function startFakeUpstream(
  handler: (reqBody: string, headers: Record<string, string | string[] | undefined>, res: import("node:http").ServerResponse, onClose: (cb: () => void) => void) => void
): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      handler(Buffer.concat(chunks).toString("utf8"), req.headers, res, (cb) => {
        res.on("close", () => {
          if (!res.writableEnded) cb();
        });
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return { server, url: `http://127.0.0.1:${addr.port}` };
}

test("Ch12: NativeModelGateway enforces sticky affinity, native signature passthrough, PRE_COMMIT failover, COMMITTED non-retry, client abort propagation, and cumulative usage overwrite", async () => {
  let upstreamAMode: "ok" | "precommit_503" | "committed_error" | "slow_abort" = "ok";
  let upstreamAAborted = false;
  let upstreamAHits = 0;
  let upstreamBHits = 0;
  let lastBetaSeen = "";

  const writeSse = (res: import("node:http").ServerResponse, event: string, data: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const upstreamA = await startFakeUpstream((_body, headers, res, onClose) => {
    upstreamAHits++;
    lastBetaSeen = String(headers["anthropic-beta"] ?? "");
    if (upstreamAMode === "precommit_503") {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { type: "overloaded_error" } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    writeSse(res, "message_start", {
      type: "message_start",
      message: {
        usage: {
          input_tokens: 200,
          cache_read_input_tokens: 1800,
          cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 0 },
        },
      },
    });
    writeSse(res, "content_block_delta", {
      type: "content_block_delta",
      delta: { type: "signature_delta", signature: "sig_opaque_xyz_123" },
    });

    if (upstreamAMode === "committed_error") {
      writeSse(res, "error", { type: "error", error: { type: "overloaded_error" } });
      res.end();
      return;
    }

    if (upstreamAMode === "slow_abort") {
      const t = setInterval(() => {
        if (!res.writableEnded) {
          writeSse(res, "content_block_delta", {
            type: "content_block_delta",
            delta: { type: "text_delta", text: "." },
          });
        }
      }, 20);
      onClose(() => {
        upstreamAAborted = true;
        clearInterval(t);
      });
      return;
    }

    // Two cumulative message_delta frames (15 then 42) -> ledger MUST record 42, NOT 57!
    writeSse(res, "message_delta", { type: "message_delta", usage: { output_tokens: 15 } });
    writeSse(res, "message_delta", { type: "message_delta", usage: { output_tokens: 42 } });
    res.end();
  });

  const upstreamB = await startFakeUpstream((_body, _headers, res) => {
    upstreamBHits++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    writeSse(res, "message_start", {
      type: "message_start",
      message: { usage: { input_tokens: 2100, cache_read_input_tokens: 0 } },
    });
    writeSse(res, "content_block_delta", {
      type: "content_block_delta",
      delta: { type: "text_delta", text: "from-b" },
    });
    writeSse(res, "message_delta", { type: "message_delta", usage: { output_tokens: 9 } });
    res.end();
  });

  const deployments: UpstreamDeployment[] = [
    { id: "up-a", baseUrl: upstreamA.url, protocolFamily: "anthropic", zdrCompliant: true, healthy: true },
    { id: "up-b", baseUrl: upstreamB.url, protocolFamily: "anthropic", zdrCompliant: true, healthy: true },
    { id: "up-non-zdr", baseUrl: upstreamB.url, protocolFamily: "anthropic", zdrCompliant: false, healthy: true },
  ];
  const router = new StickyAffinityRouter(deployments, { pinTtlMs: 60_000 });
  const gateway = new NativeModelGateway({ router, keepaliveIntervalMs: 5000 });
  const { url: gwUrl } = await gateway.listen();

  try {
    // 1. Force pin onto up-a (with ZDR required so up-non-zdr is excluded) and verify sticky affinity + native passthrough + cumulative usage overwrite
    router.repin({ affinityKey: "sess-sticky", protocolFamily: "anthropic", requireZdr: true, deploymentId: "up-a" });
    const r1 = await fetch(`${gwUrl}/v1/messages`, {
      method: "POST",
      headers: { "x-session-id": "sess-sticky", "x-require-zdr": "true", "anthropic-beta": "interleaved-thinking-2025-05-14" },
      body: JSON.stringify({ model: "claude-sonnet", stream: true }),
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get("x-gateway-deployment"), "up-a");
    const body1 = await r1.text();
    assert.match(body1, /sig_opaque_xyz_123/, "Opaque signature_delta must pass through byte-for-byte");
    assert.equal(lastBetaSeen, "interleaved-thinking-2025-05-14");
    const rec1 = gateway.getLedger().at(-1)!;
    assert.equal(rec1.outputTokens, 42, "Cumulative message_delta MUST overwrite, never sum (42 != 57)");
    assert.equal(rec1.cacheReadTokens, 1800);
    assert.equal(rec1.usageSource, "upstream");

    // Second turn stays sticky on up-a
    const r2 = await fetch(`${gwUrl}/v1/messages`, {
      method: "POST",
      headers: { "x-session-id": "sess-sticky", "x-require-zdr": "true" },
      body: JSON.stringify({ model: "claude-sonnet", stream: true }),
    });
    assert.equal(r2.headers.get("x-gateway-deployment"), "up-a");
    await r2.text();
    assert.equal(upstreamAHits, 2);
    assert.equal(upstreamBHits, 0);

    // 2. COMMITTED mid-stream error on up-a MUST NOT retry up-b; forwards native error and flags truncated usage
    upstreamAMode = "committed_error";
    const r3 = await fetch(`${gwUrl}/v1/messages`, {
      method: "POST",
      headers: { "x-session-id": "sess-sticky", "x-require-zdr": "true" },
      body: JSON.stringify({ model: "claude-sonnet", stream: true }),
    });
    const body3 = await r3.text();
    assert.equal(upstreamBHits, 0, "COMMITTED error must NEVER silently retry another upstream");
    assert.match(body3, /overloaded_error/);
    assert.equal(gateway.getLedger().at(-1)!.usageSource, "estimated_truncated");

    // 3. PRE_COMMIT 503 on up-a safely fails over to up-b AND re-pins subsequent turns onto up-b
    upstreamAMode = "precommit_503";
    const r4 = await fetch(`${gwUrl}/v1/messages`, {
      method: "POST",
      headers: { "x-session-id": "sess-sticky", "x-require-zdr": "true" },
      body: JSON.stringify({ model: "claude-sonnet", stream: true }),
    });
    assert.equal(r4.status, 200);
    assert.equal(r4.headers.get("x-gateway-deployment"), "up-b");
    assert.match(await r4.text(), /from-b/);
    assert.equal(upstreamBHits, 1);

    // Next turn stays pinned on up-b (hysteresis prevents immediate bounce back to up-a)
    upstreamAMode = "ok";
    const r5 = await fetch(`${gwUrl}/v1/messages`, {
      method: "POST",
      headers: { "x-session-id": "sess-sticky", "x-require-zdr": "true" },
      body: JSON.stringify({ model: "claude-sonnet", stream: true }),
    });
    assert.equal(r5.headers.get("x-gateway-deployment"), "up-b");
    await r5.text();

    // 4. Client disconnect immediately aborts upstream stream to stop billing
    router.repin({ affinityKey: "sess-abort", protocolFamily: "anthropic", deploymentId: "up-a" });
    upstreamAMode = "slow_abort";
    const ac = new AbortController();
    const r6 = await fetch(`${gwUrl}/v1/messages`, {
      method: "POST",
      headers: { "x-session-id": "sess-abort" },
      body: JSON.stringify({ model: "claude-sonnet", stream: true }),
      signal: ac.signal,
    });
    const reader = r6.body!.getReader();
    await reader.read(); // wait for first chunk to commit
    ac.abort();
    await reader.cancel().catch(() => {});
    // Give loopback socket a brief tick to propagate TCP FIN to upstreamA
    for (let i = 0; i < 25 && !upstreamAAborted; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(upstreamAAborted, true, "Client abort MUST propagate to upstream to stop token generation");

    // 5. Compliance hard filter: ZDR request refuses to route when all ZDR deployments are unhealthy
    // even though `up-non-zdr` is still healthy!
    deployments[0]!.healthy = false;
    deployments[1]!.healthy = false;
    const r7 = await fetch(`${gwUrl}/v1/messages`, {
      method: "POST",
      headers: { "x-session-id": "sess-zdr", "x-require-zdr": "true" },
      body: JSON.stringify({ model: "claude-sonnet", stream: true }),
    });
    assert.equal(r7.status, 503);
    assert.match(await r7.text(), /compliance boundary/);
  } finally {
    await gateway.close();
    await new Promise<void>((resolve) => upstreamA.server.close(() => resolve()));
    await new Promise<void>((resolve) => upstreamB.server.close(() => resolve()));
  }
});
