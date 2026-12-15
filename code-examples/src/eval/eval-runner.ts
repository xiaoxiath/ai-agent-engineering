/**
 * Multi-Trial Eval Runner Computing Overflow-Safe pass@k and pass^k (Ch10).
 *
 * Formulas grounded in:
 * - Chen et al. (2021), "Evaluating Large Language Models Trained on Code" (Codex, arXiv:2107.03374):
 *     pass@k = 1 - C(n - c, k) / C(n, k) = 1 - prod_{i=0..k-1} (n - c - i) / (n - i)
 * - Yao et al. (2024), "τ-bench" (arXiv:2406.12045) & Anthropic Evals (2026):
 *     pass^k = C(c, k) / C(n, k) = prod_{i=0..k-1} (c - i) / (n - i)
 *
 * Computing the ratio iteratively avoids IEEE-754 factorial/binomial Infinity overflow
 * for large n (e.g., n = 1100, k = 550 returns exact 0.5 instead of NaN).
 */

import type { AgentEvent } from "../core/events.js";
import type { AgentRunResult } from "../core/types.js";
import type { EvalGrader, GradeResult } from "./graders.js";

function validateCombinatorialArgs(n: number, c: number, k: number): void {
  if (!Number.isInteger(n) || !Number.isInteger(c) || !Number.isInteger(k)) {
    throw new Error(`n (${n}), c (${c}), and k (${k}) must be integers.`);
  }
  if (n <= 0 || c < 0 || c > n || k <= 0 || k > n) {
    throw new Error(`Invalid combinatorial bounds: n=${n}, c=${c}, k=${k}.`);
  }
}

/** Overflow-safe unbiased estimator of pass@k given `c` passing trials out of `n` total trials. */
export function computePassAtK(n: number, c: number, k: number): number {
  validateCombinatorialArgs(n, c, k);
  if (n - c < k) return 1;
  let failProb = 1;
  for (let i = 0; i < k; i++) {
    failProb *= (n - c - i) / (n - i);
  }
  return 1 - failProb;
}

/** Overflow-safe unbiased estimator of pass^k (all k runs succeed) per Yao et al. (τ-bench, 2024). */
export function computePassPowerK(n: number, c: number, k: number): number {
  validateCombinatorialArgs(n, c, k);
  if (c < k) return 0;
  let allPassProb = 1;
  for (let i = 0; i < k; i++) {
    allPassProb *= (c - i) / (n - i);
  }
  return allPassProb;
}

export interface EvalTask {
  readonly id: string;
  readonly runTrial: (
    trialIndex: number
  ) => Promise<AgentRunResult | { readonly result: AgentRunResult; readonly events?: readonly AgentEvent[] }>;
  readonly graders: readonly EvalGrader[];
}

export interface TaskEvalReport {
  readonly taskId: string;
  readonly trials: number;
  readonly passedTrials: number;
  readonly passAt1: number;
  readonly passAtK: number;
  readonly passPowerK: number;
  readonly k: number;
  readonly trialGrades: readonly (readonly GradeResult[])[];
}

export async function runEvalSuite(
  tasks: readonly EvalTask[],
  trialsPerTask: number,
  k: number
): Promise<TaskEvalReport[]> {
  if (!Number.isInteger(trialsPerTask) || trialsPerTask <= 0) {
    throw new Error(`trialsPerTask must be a positive integer, got ${trialsPerTask}`);
  }
  if (!Number.isInteger(k) || k <= 0 || k > trialsPerTask) {
    throw new Error(`k (${k}) must be an integer between 1 and trialsPerTask (${trialsPerTask})`);
  }

  const reports: TaskEvalReport[] = [];

  for (const task of tasks) {
    if (task.graders.length === 0) {
      throw new Error(`EvalTask "${task.id}" must define at least one grader (fail-closed).`);
    }

    let passedTrials = 0;
    const trialGrades: GradeResult[][] = [];

    for (let t = 0; t < trialsPerTask; t++) {
      let trialResult: AgentRunResult;
      let trialEvents: readonly AgentEvent[] | undefined;

      try {
        const raw = await task.runTrial(t);
        if ("result" in raw) {
          trialResult = raw.result;
          trialEvents = raw.events;
        } else {
          trialResult = raw;
        }
      } catch (err) {
        trialGrades.push([
          {
            graderName: "trial_execution",
            passed: false,
            score: 0,
            reason: `Trial threw unhandled error: ${err instanceof Error ? err.message : String(err)}`,
          },
        ]);
        continue;
      }

      const grades: GradeResult[] = [];
      for (const grader of task.graders) {
        try {
          grades.push(await grader({ caseId: task.id, result: trialResult, events: trialEvents }));
        } catch (err) {
          grades.push({
            graderName: "grader_error",
            passed: false,
            score: 0,
            reason: `Grader threw runtime error: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
      trialGrades.push(grades);
      if (grades.every((g) => g.passed)) {
        passedTrials++;
      }
    }

    reports.push({
      taskId: task.id,
      trials: trialsPerTask,
      passedTrials,
      passAt1: computePassAtK(trialsPerTask, passedTrials, 1),
      passAtK: computePassAtK(trialsPerTask, passedTrials, k),
      passPowerK: computePassPowerK(trialsPerTask, passedTrials, k),
      k,
      trialGrades,
    });
  }

  return reports;
}
