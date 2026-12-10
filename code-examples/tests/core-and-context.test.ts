import assert from "node:assert/strict";
import test from "node:test";
import { compactContext } from "../src/context/compactor.js";
import { buildStablePrefix, PrefixStabilityGuard } from "../src/context/context-manager.js";
import { runAgentLoop } from "../src/core/agent-loop.js";
import { composeHooks } from "../src/core/hooks.js";
import { ScriptedModelProvider } from "../src/core/mock-provider.js";
import type { Message, RegisteredTool } from "../src/core/types.js";

test("runAgentLoop completes a multi-step tool loop and applies composed hooks", async () => {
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
});

test("runAgentLoop detects identical consecutive doom loops", async () => {
  const noopTool: RegisteredTool = {
    definition: {
      name: "noop",
      description: "No-op tool",
      parameters: { type: "object", properties: {} },
    },
    async execute() {
      return { output: "still broken", isError: true };
    },
  };

  const repeatedTurn = {
    finishReason: "tool_calls" as const,
    usage: { inputTokens: 50, outputTokens: 10 },
    message: {
      role: "assistant" as const,
      content: "Retrying",
      toolCalls: [{ id: "dup", name: "noop", arguments: {} }],
    },
  };

  const res = await runAgentLoop([{ role: "user", content: "Fix it" }], {
    model: "test-model",
    systemPrompt: "Fix it",
    provider: new ScriptedModelProvider([repeatedTurn, repeatedTurn, repeatedTurn, repeatedTurn]),
    tools: [noopTool],
    maxRepeatedToolCalls: 3,
  });

  assert.equal(res.stopReason, "doom_loop");
  assert.equal(res.steps, 3);
});

test("buildStablePrefix keeps identical hash regardless of input tool order and detects cache busts", () => {
  const toolA = {
    name: "alpha",
    description: "A",
    parameters: { type: "object" as const, properties: {} },
  };
  const toolB = {
    name: "beta",
    description: "B",
    parameters: { type: "object" as const, properties: {} },
  };

  const p1 = buildStablePrefix({ baseInstructions: "Core", tools: [toolB, toolA] });
  const p2 = buildStablePrefix({ baseInstructions: "Core", tools: [toolA, toolB] });
  const p3 = buildStablePrefix({ baseInstructions: "Core 2026-12-10T11:00:00Z", tools: [toolA, toolB] });

  assert.equal(p1.prefixHash, p2.prefixHash);
  assert.notEqual(p1.prefixHash, p3.prefixHash);

  const guard = new PrefixStabilityGuard();
  assert.equal(guard.record(p1.prefixHash).cacheStable, true);
  assert.equal(guard.record(p2.prefixHash).cacheStable, true);
  const bust = guard.record(p3.prefixHash);
  assert.equal(bust.cacheStable, false);
  assert.equal(bust.invalidations, 1);
});

test("compactContext performs Tier-1 tool pruning before Tier-2 structured summary", () => {
  const verboseLog = "log line ".repeat(500);
  const messages: Message[] = [
    { role: "user", content: "Investigate test failure" },
    { role: "tool", toolName: "run_tests", toolCallId: "t1", content: verboseLog },
    { role: "assistant", content: "Analyzing error" },
    { role: "user", content: "Now patch it" },
    { role: "assistant", content: "Patching..." },
  ];

  const tier1 = compactContext(messages, {
    maxContextTokens: 300,
    keepRecentMessages: 2,
  });
  assert.equal(tier1.compacted, true);
  assert.equal(tier1.strategy, "tier1_tool_pruning");
  assert.ok(tier1.afterTokens < tier1.beforeTokens);

  const tier2 = compactContext(messages, {
    maxContextTokens: 60,
    keepRecentMessages: 2,
  });
  assert.equal(tier2.compacted, true);
  assert.equal(tier2.strategy, "tier2_structured_summary");
  assert.ok(tier2.messages[0]?.content.includes("[STRUCTURED_CONTEXT_HANDOFF]"));
});
