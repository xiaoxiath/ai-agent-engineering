/**
 * Multi-Trial Eval Runner Computing Exact pass@k and pass^k (Ch10).
 *
 * Formulas grounded in Codex / τ-bench (Yao et al., 2024) & Anthropic Evals (2026):
 * - pass@k (unbiased estimator): probability of >= 1 success in k samples out of n trials:
 *     1 - C(n - c, k) / C(n, k)
 * - pass^k (reliability / consistency): probability that ALL k independent trials succeed:
 *     C(c, k) / C(n, k)  (unbiased finite-sample estimator from Yao et al., τ-bench)
 */

import type { AgentRunResult } from "../core/types.js";
import type { EvalGrader, GradeResult } from "./graders.js";

function binomial(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  if (k === 0 || k === n) return 1;
  const m = Math.min(k, n - k);
  let res = 1;
  for (let i = 1; i <= m; i++) {
    res = (res * (n - m + i)) / i;
  }
  return res;
}

/** Unbiased estimator of pass@k given `c` passing trials out of `n` total trials. */
export function computePassAtK(n: number, c: number, k: number): number {
  if (k > n) throw new Error(`k (${k}) cannot exceed n (${n})`);
  if (n - c < k) return 1;
  return 1 - binomial(n - c, k) / binomial(n, k);
}

/** Unbiased estimator of pass^k (all k runs succeed) per Yao et al. (τ-bench, 2024). */
export function computePassPowerK(n: number, c: number, k: number): number {
  if (k > n) throw new Error(`k (${k}) cannot exceed n (${n})`);
  if (c < k) return 0;
  return binomial(c, k) / binomial(n, k);
}

export interface EvalTask {
  readonly id: string;
  readonly runTrial: (trialIndex: number) => Promise<AgentRunResult>;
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
  const reports: TaskEvalReport[] = [];

  for (const task of tasks) {
    let passedTrials = 0;
    const trialGrades: GradeResult[][] = [];

    for (let t = 0; t < trialsPerTask; t++) {
      const result = await task.runTrial(t);
      const grades: GradeResult[] = [];
      for (const grader of task.graders) {
        grades.push(await grader({ caseId: task.id, result }));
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
