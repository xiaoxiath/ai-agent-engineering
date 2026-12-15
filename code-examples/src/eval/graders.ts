/**
 * Agent Eval Graders: Environment State Assertions, Text Checks & Trajectory Guards (Ch10).
 *
 * Follows Anthropic's "Demystifying evals for AI agents" (2026):
 * prefer deterministic environment-state graders over fragile string matching,
 * and audit trajectories from full append-only event logs when compaction is enabled.
 */

import type { AgentEvent } from "../core/events.js";
import type { AgentRunResult } from "../core/types.js";

export interface GradeResult {
  readonly graderName: string;
  readonly passed: boolean;
  readonly score: number; // 0..1
  readonly reason: string;
}

export interface EvalCaseContext {
  readonly caseId: string;
  readonly result: AgentRunResult;
  /** Optional full uncompacted event log so trajectory checks never miss compacted turns. */
  readonly events?: readonly AgentEvent[];
}

export type EvalGrader = (ctx: EvalCaseContext) => Promise<GradeResult> | GradeResult;

/**
 * Deterministic final-state grader: inspects real external state (filesystem, DB row,
 * test exit code) independently of what the model claimed in its final text response.
 */
export function stateAssertionGrader(
  name: string,
  check: (ctx: EvalCaseContext) => Promise<{ readonly passed: boolean; readonly reason: string }> | {
    readonly passed: boolean;
    readonly reason: string;
  }
): EvalGrader {
  return async (ctx) => {
    const out = await check(ctx);
    return {
      graderName: name,
      passed: out.passed,
      score: out.passed ? 1 : 0,
      reason: out.reason,
    };
  };
}

/** Lightweight text grader checking completed final output contains an expected substring. */
export function finalOutputContains(expectedSubstring: string): EvalGrader {
  return ({ result }) => {
    const ok = result.stopReason === "completed" && result.finalOutput.includes(expectedSubstring);
    return {
      graderName: "final_output_contains",
      passed: ok,
      score: ok ? 1 : 0,
      reason: ok
        ? `Output contained expected substring "${expectedSubstring}".`
        : `Expected "${expectedSubstring}" in completed output; stopReason=${result.stopReason}.`,
    };
  };
}

/**
 * Trajectory constraint grader enforcing step budgets and forbidding disallowed tool names.
 * Prefers inspecting the uncompacted `events` stream when supplied; falls back to `result.messages`.
 */
export function trajectoryPolicyGrader(opts: {
  readonly maxAllowedSteps: number;
  readonly forbiddenTools?: readonly string[];
}): EvalGrader {
  const forbidden = new Set(opts.forbiddenTools ?? []);
  return ({ result, events }) => {
    if (result.steps > opts.maxAllowedSteps) {
      return {
        graderName: "trajectory_policy",
        passed: false,
        score: 0,
        reason: `Exceeded step budget: ${result.steps} > ${opts.maxAllowedSteps}.`,
      };
    }

    if (events) {
      for (const ev of events) {
        if (
          (ev.type === "tool_call_requested" ||
            ev.type === "tool_call_started" ||
            ev.type === "tool_call_blocked") &&
          forbidden.has(ev.toolCall.name)
        ) {
          return {
            graderName: "trajectory_policy",
            passed: false,
            score: 0,
            reason: `Agent attempted forbidden tool "${ev.toolCall.name}" (from uncompacted event log).`,
          };
        }
      }
    } else {
      for (const msg of result.messages) {
        for (const tc of msg.toolCalls ?? []) {
          if (forbidden.has(tc.name)) {
            return {
              graderName: "trajectory_policy",
              passed: false,
              score: 0,
              reason: `Agent attempted forbidden tool "${tc.name}".`,
            };
          }
        }
        for (const compactedTool of msg.compactedToolNames ?? []) {
          if (forbidden.has(compactedTool)) {
            return {
              graderName: "trajectory_policy",
              passed: false,
              score: 0,
              reason: `Agent attempted forbidden tool "${compactedTool}" (from compacted summary metadata).`,
            };
          }
        }
      }
    }

    return {
      graderName: "trajectory_policy",
      passed: true,
      score: 1,
      reason: `Trajectory stayed within ${result.steps}/${opts.maxAllowedSteps} steps with no forbidden tools.`,
    };
  };
}
