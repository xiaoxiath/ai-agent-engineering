/**
 * Context-Isolated Subagent Dispatcher (Ch07).
 *
 * Implements the safe multi-agent pattern highlighted by Anthropic & Cognition:
 * - Bounded fan-out concurrency (`maxConcurrency`, default 4)
 * - Propagates parent `AbortSignal`, `HarnessHooks`, and `EventBus` (nested `isRoot: false`)
 * - Isolates per-subagent errors so one failing worker never drops sibling results
 * - Propagates taint provenance when parent context already ingested untrusted input
 */

import { runAgentLoop } from "../core/agent-loop.js";
import type { EventBus } from "../core/events.js";
import type { HarnessHooks } from "../core/hooks.js";
import type { ModelProvider, RegisteredTool } from "../core/types.js";
import { truncateToolOutput } from "../tools/registry.js";

export interface SubagentBrief {
  readonly role: string;
  readonly task: string;
  readonly maxSteps?: number;
}

export interface SubagentReport {
  readonly role: string;
  readonly stopReason: string;
  readonly summary: string;
  readonly steps: number;
  readonly totalTokens: number;
  readonly provenance: "tool_output" | "untrusted_external";
  readonly errorMessage?: string;
}

export interface SubagentDispatcherConfig {
  readonly model: string;
  readonly provider: ModelProvider;
  /** Only tools explicitly marked `sideEffect === "read_only"` are granted by default. */
  readonly tools: readonly RegisteredTool[];
  readonly workspaceRoot?: string;
  /** Caps simultaneous subagent executions (default 4). */
  readonly maxConcurrency?: number;
  /** Caps returned summary size per subagent so noisy reports never bloat parent context. */
  readonly maxSummaryChars?: number;
  /** Set true if parent context already ingested untrusted external inputs. */
  readonly parentTainted?: boolean;
  readonly hooks?: HarnessHooks;
  readonly eventBus?: EventBus;
  readonly signal?: AbortSignal;
}

export async function runReadOnlySubagents(
  briefs: readonly SubagentBrief[],
  config: SubagentDispatcherConfig
): Promise<SubagentReport[]> {
  const safeTools = config.tools.filter((t) => t.definition.sideEffect === "read_only");
  const maxConcurrency = Math.max(1, config.maxConcurrency ?? 4);
  const maxSummaryChars = config.maxSummaryChars ?? 4000;
  const results = new Array<SubagentReport>(briefs.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (true) {
      const idx = nextIndex++;
      if (idx >= briefs.length) return;
      const brief = briefs[idx]!;

      if (config.signal?.aborted) {
        results[idx] = {
          role: brief.role,
          stopReason: "aborted",
          summary: "",
          steps: 0,
          totalTokens: 0,
          provenance: config.parentTainted ? "untrusted_external" : "tool_output",
          errorMessage: "Cancelled before subagent start",
        };
        continue;
      }

      const systemPrompt = [
        `You are a focused read-only subagent acting as: ${brief.role}.`,
        "Investigate strictly within your assigned task and return a concise, factual summary with file paths.",
        "Explicitly list any unverified assumptions under `not_verified`.",
        "Never attempt to modify files or execute external side effects.",
      ].join("\n");

      try {
        const result = await runAgentLoop(
          [
            {
              role: "user",
              content: brief.task,
              provenance: config.parentTainted ? "untrusted_external" : "trusted_user",
            },
          ],
          {
            model: config.model,
            systemPrompt,
            provider: config.provider,
            tools: safeTools,
            maxSteps: brief.maxSteps ?? 6,
            isRoot: false,
            workspaceRoot: config.workspaceRoot,
            hooks: config.hooks,
            eventBus: config.eventBus,
            signal: config.signal,
          }
        );

        const sawUntrusted =
          config.parentTainted ||
          result.messages.some((m) => m.provenance === "untrusted_external");

        results[idx] = {
          role: brief.role,
          stopReason: result.stopReason,
          summary: truncateToolOutput(result.finalOutput, maxSummaryChars),
          steps: result.steps,
          totalTokens: result.totalUsage.inputTokens + result.totalUsage.outputTokens,
          provenance: sawUntrusted ? "untrusted_external" : "tool_output",
          errorMessage: result.errorMessage,
        };
      } catch (err) {
        results[idx] = {
          role: brief.role,
          stopReason: "error",
          summary: "",
          steps: 0,
          totalTokens: 0,
          provenance: config.parentTainted ? "untrusted_external" : "tool_output",
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }

  const poolSize = Math.min(maxConcurrency, briefs.length);
  await Promise.all(Array.from({ length: poolSize }, () => worker()));
  return results;
}
