/**
 * Minimal 50-Line Agent Loop — Beginner Entry Point (Ch02 §2.1).
 *
 * Read this file BEFORE opening the full 700-line production harness (`src/core/agent-loop.ts`).
 * Every production feature in this book (Hooks, PolicyEngine, SteeringQueue, Compactor,
 * Checkpoints) wraps around this exact four-step skeleton:
 *   1. Call the model with (systemPrompt, messages, toolDefinitions).
 *   2. Append the assistant message; if no tool calls, return the final answer.
 *   3. Execute each requested tool and append a paired `role: "tool"` observation.
 *   4. Loop until done or `maxSteps` is reached.
 */

import { pathToFileURL } from "node:url";
import { ScriptedModelProvider } from "../core/mock-provider.js";
import type { Message, ModelProvider, RegisteredTool } from "../core/types.js";

export async function runMinimalLoop(
  userPrompt: string,
  provider: ModelProvider,
  tools: readonly RegisteredTool[],
  maxSteps = 6
): Promise<{ readonly finalOutput: string; readonly steps: number; readonly messages: readonly Message[] }> {
  const toolMap = new Map(tools.map((t) => [t.definition.name, t]));
  const definitions = tools.map((t) => t.definition);
  const messages: Message[] = [{ role: "user", content: userPrompt, provenance: "trusted_user" }];

  for (let step = 1; step <= maxSteps; step++) {
    const res = await provider.generate({
      model: "demo-model",
      systemPrompt: "You are a concise engineering assistant. Use tools when needed.",
      messages,
      tools: definitions,
    });
    messages.push(res.message);

    const calls = res.message.toolCalls ?? [];
    if (calls.length === 0) {
      return { finalOutput: res.message.content, steps: step, messages };
    }
    if (res.finishReason === "length" || res.finishReason === "content_filter" || res.finishReason === "error") {
      throw new Error(`Refusing to execute tool calls after abnormal finishReason="${res.finishReason}"`);
    }

    for (const call of calls) {
      const tool = toolMap.get(call.name);
      const result = tool
        ? await tool.execute(call.arguments, { sessionId: "minimal-demo", step })
        : { output: `[UNKNOWN_TOOL] "${call.name}" is not registered.`, isError: true };
      messages.push({
        role: "tool",
        toolCallId: call.id,
        toolName: call.name,
        content: result.output,
        isError: result.isError,
        provenance: "tool_output",
      });
    }
  }
  throw new Error(`Exceeded maxSteps (${maxSteps}) without a final answer`);
}

export async function runMinimalDemo() {
  const getTimeTool: RegisteredTool = {
    definition: {
      name: "get_service_status",
      description: "Returns the health status of a named service.",
      parameters: {
        type: "object",
        properties: {
          service: { type: "string", description: "Name of the service to inspect." },
        },
        required: ["service"],
      },
      sideEffect: "read_only",
    },
    async execute(args) {
      return { output: JSON.stringify({ service: args.service, healthy: true, latencyMs: 18 }), isError: false };
    },
  };

  const provider = new ScriptedModelProvider([
    {
      message: {
        role: "assistant",
        content: "Checking payments service health first.",
        toolCalls: [{ id: "call-1", name: "get_service_status", arguments: { service: "payments" } }],
      },
      finishReason: "tool_calls",
      usage: { inputTokens: 120, outputTokens: 28 },
    },
    {
      message: {
        role: "assistant",
        content: "The payments service is healthy (p50 latency 18 ms).",
      },
      finishReason: "stop",
      usage: { inputTokens: 190, outputTokens: 18 },
    },
  ]);

  return runMinimalLoop("Check if payments is healthy.", provider, [getTimeTool]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = await runMinimalDemo();
  console.log(JSON.stringify({ steps: out.steps, finalOutput: out.finalOutput }, null, 2));
}
