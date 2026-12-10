/**
 * Agent Eval Graders: Final-State Assertions & Trajectory Constraints (Ch10).
 *
 * Follows Anthropic's "Demystifying evals for AI agents" (2026):
 * prefer deterministic outcome/state graders over rigid step-by-step path matching,
 * and layer trajectory guards (max steps, forbidden tools) alongside them.
 */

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
}

export type EvalGrader = (ctx: EvalCaseContext) => Promise<GradeResult> | GradeResult;

/** Deterministic grader checking final output matches expected predicate/substring. */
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

/** Trajectory constraint grader enforcing step budgets and forbidding disallowed tool calls. */
export function trajectoryPolicyGrader(opts: {
  readonly maxAllowedSteps: number;
  readonly forbiddenTools?: readonly string[];
}): EvalGrader {
  const forbidden = new Set(opts.forbiddenTools ?? []);
  return ({ result }) => {
    if (result.steps > opts.maxAllowedSteps) {
      return {
        graderName: "trajectory_policy",
        passed: false,
        score: 0,
        reason: `Exceeded step budget: ${result.steps} > ${opts.maxAllowedSteps}.`,
      };
    }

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
    }

    return {
      graderName: "trajectory_policy",
      passed: true,
      score: 1,
      reason: `Trajectory stayed within ${result.steps}/${opts.maxAllowedSteps} steps with no forbidden tools.`,
    };
  };
}
