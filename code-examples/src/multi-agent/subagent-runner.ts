/**
 * Context-Isolated Subagent Dispatcher (Ch07).
 *
 * Implements the safe multi-agent pattern highlighted by Anthropic & Cognition:
 * dispatch focused, read-only (or narrowly scoped) subagents with fresh context
 * windows so noisy intermediate tool traces never pollute the parent agent's
 * reasoning stream—only the final synthesized report returns to the parent.
 */

import { runAgentLoop } from "../core/agent-loop.js";
import type { ModelProvider, RegisteredTool } from "../core/types.js";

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
}

export interface SubagentDispatcherConfig {
  readonly model: string;
  readonly provider: ModelProvider;
  /** Only read-only tools are granted by default to avoid concurrent write divergence. */
  readonly tools: readonly RegisteredTool[];
  readonly workspaceRoot?: string;
}

export async function runReadOnlySubagents(
  briefs: readonly SubagentBrief[],
  config: SubagentDispatcherConfig
): Promise<SubagentReport[]> {
  const safeTools = config.tools.filter((t) => t.definition.sideEffect === "read_only");

  return Promise.all(
    briefs.map(async (brief): Promise<SubagentReport> => {
      const systemPrompt = [
        `You are a focused read-only subagent acting as: ${brief.role}.`,
        "Investigate strictly within your assigned task and return a concise, factual summary with file paths.",
        "Never attempt to modify files or execute external side effects.",
      ].join("\n");

      const result = await runAgentLoop(
        [{ role: "user", content: brief.task, provenance: "trusted_user" }],
        {
          model: config.model,
          systemPrompt,
          provider: config.provider,
          tools: safeTools,
          maxSteps: brief.maxSteps ?? 6,
          workspaceRoot: config.workspaceRoot,
        }
      );

      return {
        role: brief.role,
        stopReason: result.stopReason,
        summary: result.finalOutput,
        steps: result.steps,
        totalTokens: result.totalUsage.inputTokens + result.totalUsage.outputTokens,
      };
    })
  );
}
