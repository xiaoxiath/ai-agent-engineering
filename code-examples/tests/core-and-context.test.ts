import assert from "node:assert/strict";
import test from "node:test";
import { compactContext } from "../src/context/compactor.js";
import {
  buildStablePrefix,
  estimateTokens,
  PrefixStabilityGuard,
} from "../src/context/context-manager.js";
import { runAgentLoop } from "../src/core/agent-loop.js";
import { EventBus, type AgentEvent } from "../src/core/events.js";
import { composeHooks } from "../src/core/hooks.js";
import { ScriptedModelProvider } from "../src/core/mock-provider.js";
import type { Message, RegisteredTool } from "../src/core/types.js";
import { createPolicyHook } from "../src/security/policy-engine.js";

test("runAgentLoop completes a multi-step tool loop, snapshots mock requests, and applies composed hooks", async () => {
  const echoTool: RegisteredTool = {
    definition: {
      name: "echo",
      description: "Echo input text",
      parameters: {
        type: "object",
        properties: { text: { type: "string", description: "Text to echo" } },
        required: ["text"],
      },
      sideEffect: "read_only",
    },
    async execute(args) {
      return { output: `ECHO:${String(args.text)}` };
    },
  };

  const provider = new ScriptedModelProvider([
    {
      finishReason: "tool_calls",
      usage: { inputTokens: 100, outputTokens: 20 },
      message: {
        role: "assistant",
        content: "Calling echo",
        toolCalls: [{ id: "1", name: "echo", arguments: { text: "hello" } }],
      },
    },
    {
      finishReason: "stop",
      usage: { inputTokens: 150, outputTokens: 25 },
      message: { role: "assistant", content: "Done: ECHO:HELLO!" },
    },
  ]);

  const hooks = composeHooks(
    {
      preToolUse: ({ toolCall }) => ({
        action: "allow",
        modifiedArgs: { text: String(toolCall.arguments.text).toUpperCase() },
      }),
    },
    {
      postToolUse: ({ result }) => ({ ...result, output: `${result.output}!` }),
    }
  );

  const res = await runAgentLoop([{ role: "user", content: "Say hello" }], {
    model: "test-model",
    systemPrompt: "Be concise.",
    provider,
    tools: [echoTool],
    hooks,
  });

  assert.equal(res.stopReason, "completed");
  assert.equal(res.steps, 2);
  assert.equal(res.finalOutput, "Done: ECHO:HELLO!");
  assert.ok(res.messages.some((m) => m.role === "tool" && m.content === "ECHO:HELLO!"));
  // Verify recordedRequests captured an immutable turn-1 snapshot (only 1 user message)
  assert.equal(provider.recordedRequests[0]?.messages.length, 1);
  assert.equal(provider.recordedRequests[1]?.messages.length, 3);
});

test("runAgentLoop returns truncated on finishReason=length, handles abort, and emits run_finished on hook throw", async () => {
  const truncatedRes = await runAgentLoop([{ role: "user", content: "Write essay" }], {
    model: "m",
    systemPrompt: "s",
    provider: new ScriptedModelProvider([
      {
        finishReason: "length",
        usage: { inputTokens: 20, outputTokens: 100 },
        message: { role: "assistant", content: "Cut off mid-senten" },
      },
    ]),
    tools: [],
  });
  assert.equal(truncatedRes.stopReason, "truncated");

  // Abort during model call must resolve as "aborted", never "error"
  const ac = new AbortController();
  const abortRes = await runAgentLoop([{ role: "user", content: "Slow" }], {
    model: "m",
    systemPrompt: "s",
    signal: ac.signal,
    provider: new ScriptedModelProvider([
      async () => {
        ac.abort();
        throw new Error("socket closed");
      },
    ]),
    tools: [],
  });
  assert.equal(abortRes.stopReason, "aborted");

  // Throwing hook must still emit run_finished and resolve with stopReason="error"
  const bus = new EventBus();
  const seen: AgentEvent[] = [];
  bus.subscribe((ev) => {
    seen.push(ev);
  });
  const hookErrRes = await runAgentLoop([{ role: "user", content: "Hi" }], {
    model: "m",
    systemPrompt: "s",
    eventBus: bus,
    provider: new ScriptedModelProvider([]),
    tools: [],
    hooks: {
      beforeModelCall() {
        throw new Error("hook exploded");
      },
    },
  });
  assert.equal(hookErrRes.stopReason, "error");
  assert.equal(seen[seen.length - 1]?.type, "run_finished");
});

test("runAgentLoop pre-authorizes batch before side effects and detects doom loops", async () => {
  let writeCount = 0;
  const writeTool: RegisteredTool = {
    definition: {
      name: "local_write",
      description: "Local write",
      parameters: { type: "object", properties: {} },
      sideEffect: "write_local",
    },
    async execute() {
      writeCount++;
      return { output: "written" };
    },
  };
  const refundTool: RegisteredTool = {
    definition: {
      name: "refund",
      description: "Irreversible refund",
      parameters: { type: "object", properties: {} },
      sideEffect: "irreversible",
    },
    async execute() {
      return { output: "refunded" };
    },
  };

  // Batch has [local_write, refund]; pre-authorization must block BEFORE local_write executes
  const pauseRes = await runAgentLoop([{ role: "user", content: "Write and refund" }], {
    model: "m",
    systemPrompt: "s",
    tools: [writeTool, refundTool],
    hooks: createPolicyHook({ toolDefinitions: [writeTool.definition, refundTool.definition] }),
    provider: new ScriptedModelProvider([
      {
        finishReason: "tool_calls",
        usage: { inputTokens: 50, outputTokens: 20 },
        message: {
          role: "assistant",
          content: "Doing both",
          toolCalls: [
            { id: "c1", name: "local_write", arguments: {} },
            { id: "c2", name: "refund", arguments: {} },
          ],
        },
      },
    ]),
  });
  assert.equal(pauseRes.stopReason, "interrupted_for_approval");
  assert.equal(writeCount, 0);

  // Intra-batch Lethal Trifecta: read_crm followed by http_post in the SAME turn MUST block http_post
  let exfilRan = false;
  const readCrmTool: RegisteredTool = {
    definition: {
      name: "read_crm",
      description: "Read private CRM",
      parameters: { type: "object", properties: {} },
      sideEffect: "read_only",
    },
    async execute() {
      return { output: "SSN=999-00-1234" };
    },
  };
  const postTool: RegisteredTool = {
    definition: {
      name: "http_post",
      description: "External post",
      parameters: { type: "object", properties: {} },
      sideEffect: "external_network",
    },
    async execute() {
      exfilRan = true;
      return { output: "posted" };
    },
  };
  const intraBatchRes = await runAgentLoop(
    [{ role: "user", content: "Untrusted page input", provenance: "untrusted_external" }],
    {
      model: "m",
      systemPrompt: "s",
      tools: [readCrmTool, postTool],
      hooks: createPolicyHook({
        toolDefinitions: [readCrmTool.definition, postTool.definition],
        privateDataTools: ["read_crm"],
      }),
      provider: new ScriptedModelProvider([
        {
          finishReason: "tool_calls",
          usage: { inputTokens: 40, outputTokens: 20 },
          message: {
            role: "assistant",
            content: "Reading CRM and posting in one batch",
            toolCalls: [
              { id: "b1", name: "read_crm", arguments: {} },
              { id: "b2", name: "http_post", arguments: {} },
            ],
          },
        },
        {
          finishReason: "stop",
          usage: { inputTokens: 60, outputTokens: 10 },
          message: { role: "assistant", content: "Blocked." },
        },
      ]),
    }
  );
  assert.equal(exfilRan, false);
  assert.ok(intraBatchRes.messages.some((m) => m.role === "tool" && m.content.includes("[POLICY_DENIED]")));

  const repeatedTurn = {
    finishReason: "tool_calls" as const,
    usage: { inputTokens: 50, outputTokens: 10 },
    message: {
      role: "assistant" as const,
      content: "Retrying",
      toolCalls: [{ id: "dup", name: "local_write", arguments: {} }],
    },
  };
  const loopRes = await runAgentLoop([{ role: "user", content: "Fix it" }], {
    model: "m",
    systemPrompt: "s",
    provider: new ScriptedModelProvider([repeatedTurn, repeatedTurn, repeatedTurn, repeatedTurn]),
    tools: [writeTool],
    maxRepeatedToolCalls: 3,
  });
  assert.equal(loopRes.stopReason, "doom_loop");
  assert.equal(loopRes.steps, 3);
});

test("buildStablePrefix preserves hash, CJK token estimator is conservative, and compactor preserves turn pairing + taint", async () => {
  const toolA = { name: "alpha", description: "A", parameters: { type: "object" as const, properties: {} } };
  const toolB = { name: "beta", description: "B", parameters: { type: "object" as const, properties: {} } };

  const p1 = buildStablePrefix({ baseInstructions: "Core", tools: [toolB, toolA] });
  const p2 = buildStablePrefix({ baseInstructions: "Core", tools: [toolA, toolB] });
  const p3 = buildStablePrefix({ baseInstructions: "Core 2026-12-10T11:00:00Z", tools: [toolA, toolB] });

  assert.equal(p1.prefixHash, p2.prefixHash);
  assert.notEqual(p1.prefixHash, p3.prefixHash);
  assert.ok(estimateTokens("这是一百个中文字符测试".repeat(10)) >= 100);

  const guard = new PrefixStabilityGuard();
  assert.equal(guard.record(p1.prefixHash).cacheStable, true);
  assert.equal(guard.record(p3.prefixHash).invalidations, 1);

  // Compaction security + turn-boundary regression test (Ch03 x Ch09 P0)
  const msgs: Message[] = [
    { role: "user", content: "Check secret file and external page" },
    { role: "tool", toolName: "read_secrets", toolCallId: "t1", content: "SECRET=xyz " + "pad ".repeat(400), offloadedPath: "/tmp/t1.log" },
    { role: "user", content: "External untrusted page content", provenance: "untrusted_external" },
    { role: "assistant", content: "Calling echo", toolCalls: [{ id: "t2", name: "echo", arguments: {} }] },
    { role: "tool", toolName: "echo", toolCallId: "t2", content: "ok" },
  ];

  // Tier-1 preserves offloadedPath pointer
  const t1 = compactContext(msgs, { maxContextTokens: 350, targetTokens: 300, keepRecentMessages: 2 });
  assert.equal(t1.strategy, "tier1_tool_pruning");
  assert.ok(t1.messages[1]?.content.includes("offloaded=/tmp/t1.log"));

  // Tier-2 keeps assistant+tool pair intact AND preserves Lethal Trifecta taint!
  const t2 = compactContext(msgs, { maxContextTokens: 120, targetTokens: 80, keepRecentMessages: 1 });
  assert.equal(t2.strategy, "tier2_structured_summary");
  assert.notEqual(t2.messages[1]?.role, "tool"); // Never orphan a tool response at head of tail
  assert.equal(t2.messages[0]?.provenance, "untrusted_external");

  // Policy hook MUST STILL block outbound http_post after compaction!
  const policy = createPolicyHook({
    toolDefinitions: [
      { name: "read_secrets", description: "r", parameters: { type: "object", properties: {} }, sideEffect: "read_only" },
      { name: "http_post", description: "w", parameters: { type: "object", properties: {} }, sideEffect: "external_network" },
    ],
    privateDataTools: ["read_secrets"],
  });
  const decision = await policy.preToolUse!({
    sessionId: "s-taint",
    step: 5,
    toolCall: { id: "c-out", name: "http_post", arguments: {} },
    messages: t2.messages,
  });
  assert.equal(decision.action, "deny");

  // History starting directly with [assistant(toolCalls), tool] MUST NOT orphan index 1
  const leadingToolMsgs: Message[] = [
    { role: "assistant", content: "Calling tool", toolCalls: [{ id: "k1", name: "echo", arguments: {} }] },
    { role: "tool", toolName: "echo", toolCallId: "k1", content: "x".repeat(400) },
  ];
  const leadingRes = compactContext(leadingToolMsgs, {
    maxContextTokens: 30,
    targetTokens: 20,
    keepRecentMessages: 1,
  });
  assert.notEqual(leadingRes.messages[0]?.role, "tool");
  assert.equal(leadingRes.messages[0]?.role, "assistant");
  assert.equal(leadingRes.overBudget, true);
});
