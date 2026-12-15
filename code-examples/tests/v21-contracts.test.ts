import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { runAgentLoop } from "../src/core/agent-loop.js";
import { EventBus, type AgentEvent } from "../src/core/events.js";
import { OpenAICompatibleProvider, ScriptedModelProvider } from "../src/core/mock-provider.js";
import type { ModelProvider } from "../src/core/types.js";
import { runEvalSuite } from "../src/eval/eval-runner.js";
import { trajectoryPolicyGrader } from "../src/eval/graders.js";
import { NativeModelGateway, StickyAffinityRouter } from "../src/gateway/model-gateway.js";
import { normalizeAnthropicUsage, SessionCostTracker } from "../src/observability/cost-tracker.js";

test("Metering contract: TTL mismatch, negative multipliers/tokens, and gateway zero-usage streams fail closed", async () => {
  // 1. Anthropic TTL split conflicting with declared cache_creation_input_tokens -> missing: true
  const conflicting = normalizeAnthropicUsage({
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 100,
    cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 10 },
  });
  assert.equal(conflicting.missing, true);

  // 2. Negative multipliers & out-of-range pricing throw at construction
  assert.throws(
    () => new SessionCostTracker({ inputUsd: 1, outputUsd: 1, cacheReadMultiplier: -1 }, 1),
    RangeError
  );
  assert.throws(() => new SessionCostTracker({ inputUsd: 1e303, outputUsd: 1 }, 1), RangeError);

  // 3. OpenAI-compatible negative prompt_tokens -> missing usage & non-negative totalUsage
  const badOpenAiServer = http.createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.setHeader("connection", "close");
    res.end(
      JSON.stringify({
        choices: [{ finish_reason: "stop", message: { content: "ok" } }],
        usage: { prompt_tokens: -100, completion_tokens: 10 },
      })
    );
  });
  await new Promise<void>((resolve) => badOpenAiServer.listen(0, "127.0.0.1", resolve));
  const { port: openAiPort } = badOpenAiServer.address() as AddressInfo;
  try {
    const provider = new OpenAICompatibleProvider({
      apiKey: "test-key",
      baseUrl: `http://127.0.0.1:${openAiPort}/v1`,
    });
    const out = await provider.generate({
      model: "test-model",
      systemPrompt: "sys",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
    });
    assert.equal(out.usage.missing, true);
    assert.equal(out.usage.inputTokens, 0);
  } finally {
    badOpenAiServer.closeAllConnections();
    await new Promise<void>((resolve) => badOpenAiServer.close(() => resolve()));
  }

  // 4. NativeModelGateway stream ending with message_stop but ZERO usage telemetry -> usageSource="missing"
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    res.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"hi"}}\n\n');
    res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    res.end();
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const { port: upPort } = upstream.address() as AddressInfo;

  const router = new StickyAffinityRouter([
    {
      id: "up-no-usage",
      baseUrl: `http://127.0.0.1:${upPort}`,
      protocolFamily: "anthropic",
      zdrCompliant: true,
      healthy: true,
    },
  ]);
  const gateway = new NativeModelGateway({ router });
  const gwAddr = await gateway.listen();
  try {
    const resp = await fetch(`${gwAddr.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-session-id": "s-missing-usage" },
      body: JSON.stringify({ model: "claude-sonnet-4-6", stream: true }),
    });
    assert.equal(resp.status, 200);
    await resp.text();
    const ledger = gateway.getLedger();
    const last = ledger[ledger.length - 1];
    assert.equal(last?.usageSource, "missing");
  } finally {
    await gateway.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("Trajectory grader parity & eval-runner grader_error isolation", async () => {
  const bus = new EventBus();
  const events: AgentEvent[] = [];
  bus.subscribe((ev) => {
    events.push(ev);
  });

  // Model attempts nonexistent forbidden tool `legacy_lookup`, then finishes cleanly.
  const provider = new ScriptedModelProvider([
    {
      finishReason: "tool_calls",
      usage: { inputTokens: 100, outputTokens: 20 },
      message: {
        role: "assistant",
        content: "Calling legacy_lookup",
        toolCalls: [{ id: "tc-1", name: "legacy_lookup", arguments: {} }],
      },
    },
    {
      finishReason: "stop",
      usage: { inputTokens: 140, outputTokens: 15 },
      message: { role: "assistant", content: "Done." },
    },
  ]);

  const result = await runAgentLoop([{ role: "user", content: "go" }], {
    model: "test-model",
    systemPrompt: "sys",
    provider,
    tools: [],
    eventBus: bus,
  });

  const grader = trajectoryPolicyGrader({ maxAllowedSteps: 5, forbiddenTools: ["legacy_lookup"] });
  const fromMessages = await grader({ caseId: "c1", result });
  const fromEvents = await grader({ caseId: "c1", result, events });
  assert.equal(fromMessages.passed, false);
  assert.equal(fromEvents.passed, false, "events-based trajectory grading MUST match messages-based grading");

  // Runtime grader throw on trial 2 must record grader_error and still complete trial 3
  let trialCounter = 0;
  const reports = await runEvalSuite(
    [
      {
        id: "flaky-grader",
        runTrial: async () => {
          trialCounter++;
          return result;
        },
        graders: [
          () => {
            if (trialCounter === 2) throw new Error("transient disk read error");
            return { graderName: "ok", passed: true, score: 1, reason: "ok" };
          },
        ],
      },
    ],
    3,
    1
  );
  assert.equal(trialCounter, 3);
  assert.equal(reports[0]?.passedTrials, 2);
  assert.equal(reports[0]?.trialGrades[1]?.[0]?.graderName, "grader_error");
});

test("Loop & provider contracts: reasoning_content round-trip, empty tool_calls error, doom_loop pairing, abort billing", async () => {
  // 1. OpenAICompatibleProvider preserves & replays `reasoning_content` (DeepSeek Thinking Mode) and rejects empty tool_calls finish
  let reqCount = 0;
  let secondReqBody: Record<string, unknown> | undefined;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      reqCount++;
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      res.setHeader("content-type", "application/json");
      res.setHeader("connection", "close");
      if (reqCount === 1) {
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  content: null,
                  reasoning_content: "step-1 internal chain of thought",
                  tool_calls: [{ id: "r1", type: "function", function: { name: "ping", arguments: "{}" } }],
                },
              },
            ],
            usage: { prompt_tokens: 50, completion_tokens: 20 },
          })
        );
        return;
      }
      if (reqCount === 2) {
        secondReqBody = parsed;
        res.end(
          JSON.stringify({
            choices: [{ finish_reason: "stop", message: { content: "verified" } }],
            usage: { prompt_tokens: 80, completion_tokens: 10 },
          })
        );
        return;
      }
      // 3rd call: abnormal empty tool_calls finish_reason
      res.end(
        JSON.stringify({
          choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [] } }],
          usage: { prompt_tokens: 10, completion_tokens: 1 },
        })
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const provider = new OpenAICompatibleProvider({
      apiKey: "test-key",
      baseUrl: `http://127.0.0.1:${port}/v1`,
    });
    const run = await runAgentLoop([{ role: "user", content: "ping" }], {
      model: "deepseek-reasoner",
      systemPrompt: "sys",
      provider,
      tools: [
        {
          definition: { name: "ping", description: "ping", parameters: { type: "object", properties: {} }, sideEffect: "read_only" },
          execute: async () => ({ output: "pong" }),
        },
      ],
    });
    assert.equal(run.stopReason, "completed");
    const wireMessages = (secondReqBody?.messages ?? []) as Array<Record<string, unknown>>;
    const assistantMsg = wireMessages.find((m) => m.role === "assistant");
    assert.equal(assistantMsg?.reasoning_content, "step-1 internal chain of thought");

    const emptyToolRun = await runAgentLoop([{ role: "user", content: "bad" }], {
      model: "deepseek-reasoner",
      systemPrompt: "sys",
      provider,
      tools: [],
    });
    assert.equal(emptyToolRun.stopReason, "error");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // 2. doom_loop MUST append paired error tool results so zero tool_use IDs are orphaned
  const doomProvider = new ScriptedModelProvider([
    {
      finishReason: "tool_calls",
      usage: { inputTokens: 10, outputTokens: 5 },
      message: { role: "assistant", content: "try 1", toolCalls: [{ id: "d1", name: "noop", arguments: {} }] },
    },
    {
      finishReason: "tool_calls",
      usage: { inputTokens: 10, outputTokens: 5 },
      message: { role: "assistant", content: "try 2", toolCalls: [{ id: "d2", name: "noop", arguments: {} }] },
    },
  ]);
  const doomRun = await runAgentLoop([{ role: "user", content: "loop" }], {
    model: "m",
    systemPrompt: "s",
    provider: doomProvider,
    maxRepeatedToolCalls: 2,
    tools: [
      {
        definition: { name: "noop", description: "noop", parameters: { type: "object", properties: {} }, sideEffect: "read_only" },
        execute: async () => ({ output: "ok" }),
      },
    ],
  });
  assert.equal(doomRun.stopReason, "doom_loop");
  const lastMsg = doomRun.messages[doomRun.messages.length - 1];
  assert.equal(lastMsg?.role, "tool");
  assert.equal(lastMsg?.toolCallId, "d2");
  assert.equal(lastMsg?.isError, true);

  // 3. Abort racing with completed model response MUST still settle billed usage/cost
  const ac = new AbortController();
  const bus = new EventBus();
  const cost = new SessionCostTracker({ inputUsd: 1, outputUsd: 2 }, 10);
  cost.attach(bus);
  const racingProvider: ModelProvider = {
    name: "racing-mock",
    async generate() {
      ac.abort();
      return {
        finishReason: "stop",
        usage: { inputTokens: 500, outputTokens: 50 },
        message: { role: "assistant", content: "partial" },
      };
    },
  };
  const abortedRun = await runAgentLoop([{ role: "user", content: "go" }], {
    model: "m",
    systemPrompt: "s",
    provider: racingProvider,
    tools: [],
    signal: ac.signal,
    eventBus: bus,
  });
  assert.equal(abortedRun.stopReason, "aborted");
  assert.equal(abortedRun.totalUsage.inputTokens, 500);
  assert.equal(abortedRun.totalUsage.outputTokens, 50);
  assert.equal(cost.summary().totalCostUsd, 0.0006);
});
