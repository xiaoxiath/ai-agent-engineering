/**
 * Minimal Agent Harness Core Loop (Ch01–Ch02).
 *
 * Design principles:
 * 1. Keep the execution loop small, explicit, and inspectable.
 * 2. Guard against runaway loops via maxSteps and doom-loop signature detection.
 * 3. Delegate security, truncation, compaction, and budgets to Hooks & EventBus.
 */

import { createHash, randomUUID } from "node:crypto";
import { EventBus } from "./events.js";
import type { HarnessHooks } from "./hooks.js";
import type {
  AgentRunResult,
  Message,
  ModelProvider,
  RegisteredTool,
  StopReason,
  ToolCall,
} from "./types.js";

export interface AgentLoopConfig {
  readonly sessionId?: string;
  readonly model: string;
  readonly systemPrompt: string;
  readonly provider: ModelProvider;
  readonly tools: readonly RegisteredTool[];
  readonly maxSteps?: number;
  /** Abort if the exact same (tool + args) sequence repeats N consecutive times. */
  readonly maxRepeatedToolCalls?: number;
  readonly workspaceRoot?: string;
  readonly hooks?: HarnessHooks;
  readonly eventBus?: EventBus;
  readonly signal?: AbortSignal;
}

function signatureOf(toolCalls: readonly ToolCall[]): string {
  const normalized = toolCalls.map((c) => ({
    name: c.name,
    args: sortKeys(c.arguments),
  }));
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex").slice(0, 16);
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export async function runAgentLoop(
  initialMessages: readonly Message[],
  config: AgentLoopConfig
): Promise<AgentRunResult> {
  const sessionId = config.sessionId ?? randomUUID();
  const maxSteps = config.maxSteps ?? 12;
  const maxRepeated = config.maxRepeatedToolCalls ?? 3;
  const bus = config.eventBus ?? new EventBus();

  const toolMap = new Map<string, RegisteredTool>();
  for (const t of config.tools) {
    toolMap.set(t.definition.name, t);
  }
  // Stable sorted definitions preserve KV Cache prefix across turns (Ch03).
  const activeDefinitions = [...config.tools]
    .filter((t) => !t.definition.deferred)
    .sort((a, b) => a.definition.name.localeCompare(b.definition.name))
    .map((t) => t.definition);

  let messages: Message[] = [...initialMessages];
  const totalUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };

  let lastSignature = "";
  let repeatCount = 0;
  let steps = 0;

  await bus.emit({
    type: "run_started",
    sessionId,
    timestamp: Date.now(),
    model: config.model,
  });

  const finish = async (
    stopReason: StopReason,
    finalOutput: string,
    errorMessage?: string
  ): Promise<AgentRunResult> => {
    await bus.emit({
      type: "run_finished",
      sessionId,
      timestamp: Date.now(),
      stopReason,
      steps,
    });
    return {
      sessionId,
      stopReason,
      finalOutput,
      messages,
      steps,
      totalUsage,
      errorMessage,
    };
  };

  for (let step = 1; step <= maxSteps; step++) {
    if (config.signal?.aborted) {
      return finish("aborted", "", "Run aborted by caller signal");
    }
    steps = step;

    await bus.emit({
      type: "step_started",
      sessionId,
      step,
      timestamp: Date.now(),
    });

    if (config.hooks?.beforeModelCall) {
      const pre = await config.hooks.beforeModelCall({ sessionId, step, messages });
      if (pre.abortReason) {
        return finish("budget_exceeded", "", pre.abortReason);
      }
      if (pre.messages) {
        messages = [...pre.messages];
      }
    }

    let response;
    try {
      response = await config.provider.generate(
        {
          model: config.model,
          systemPrompt: config.systemPrompt,
          messages,
          tools: activeDefinitions,
        },
        config.signal
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return finish("error", "", `Model invocation failed: ${msg}`);
    }

    totalUsage.inputTokens += response.usage.inputTokens;
    totalUsage.outputTokens += response.usage.outputTokens;
    totalUsage.cacheReadTokens += response.usage.cacheReadTokens ?? 0;
    totalUsage.cacheWriteTokens += response.usage.cacheWriteTokens ?? 0;

    messages.push(response.message);

    const toolCalls = response.message.toolCalls ?? [];
    await bus.emit({
      type: "model_responded",
      sessionId,
      step,
      timestamp: Date.now(),
      finishReason: response.finishReason,
      usage: response.usage,
      contentPreview: response.message.content.slice(0, 120),
      toolCallCount: toolCalls.length,
    });

    // Natural completion: no tool calls requested
    if (toolCalls.length === 0) {
      return finish("completed", response.message.content);
    }

    // Doom-loop guard: identical consecutive tool calls indicate a stuck model
    const sig = signatureOf(toolCalls);
    if (sig === lastSignature) {
      repeatCount++;
      if (repeatCount >= maxRepeated) {
        return finish(
          "doom_loop",
          response.message.content,
          `Detected identical tool call sequence repeated ${repeatCount} times`
        );
      }
    } else {
      lastSignature = sig;
      repeatCount = 1;
    }

    // Execute requested tool calls
    for (const call of toolCalls) {
      let effectiveCall = call;

      if (config.hooks?.preToolUse) {
        const decision = await config.hooks.preToolUse({
          sessionId,
          step,
          toolCall: call,
          messages,
        });

        if (decision.action === "ask_human") {
          await bus.emit({
            type: "tool_call_blocked",
            sessionId,
            step,
            timestamp: Date.now(),
            toolCall: call,
            reason: decision.reason,
            requiresApproval: true,
          });
          return finish("interrupted_for_approval", "", decision.reason);
        }

        if (decision.action === "deny") {
          await bus.emit({
            type: "tool_call_blocked",
            sessionId,
            step,
            timestamp: Date.now(),
            toolCall: call,
            reason: decision.reason,
            requiresApproval: false,
          });
          // Feed deterministic denial back to the model so it can adapt safely
          messages.push({
            role: "tool",
            toolCallId: call.id,
            toolName: call.name,
            content: `[POLICY_DENIED] ${decision.reason}`,
            isError: true,
            provenance: "tool_output",
          });
          continue;
        }

        if (decision.modifiedArgs) {
          effectiveCall = { ...call, arguments: decision.modifiedArgs };
        }
      }

      const registered = toolMap.get(effectiveCall.name);
      if (!registered) {
        messages.push({
          role: "tool",
          toolCallId: effectiveCall.id,
          toolName: effectiveCall.name,
          content: `[TOOL_NOT_FOUND] Unknown tool "${effectiveCall.name}". Available: ${[
            ...toolMap.keys(),
          ].join(", ")}`,
          isError: true,
          provenance: "tool_output",
        });
        continue;
      }

      await bus.emit({
        type: "tool_call_started",
        sessionId,
        step,
        timestamp: Date.now(),
        toolCall: effectiveCall,
      });

      const startedAt = Date.now();
      let result;
      try {
        result = await registered.execute(effectiveCall.arguments, {
          sessionId,
          step,
          workspaceRoot: config.workspaceRoot,
          signal: config.signal,
        });
      } catch (err) {
        result = {
          output: `[TOOL_EXECUTION_ERROR] ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
          provenance: "tool_output" as const,
        };
      }
      const durationMs = Date.now() - startedAt;

      if (config.hooks?.postToolUse) {
        result = await config.hooks.postToolUse({
          sessionId,
          step,
          toolCall: effectiveCall,
          result,
          durationMs,
        });
      }

      await bus.emit({
        type: "tool_call_completed",
        sessionId,
        step,
        timestamp: Date.now(),
        toolCall: effectiveCall,
        result,
        durationMs,
      });

      messages.push({
        role: "tool",
        toolCallId: effectiveCall.id,
        toolName: effectiveCall.name,
        content: result.output,
        isError: result.isError,
        provenance: result.provenance ?? "tool_output",
      });
    }
  }

  return finish("max_steps", "", `Reached maxSteps (${maxSteps}) without completion`);
}
