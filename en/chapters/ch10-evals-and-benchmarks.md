# Chapter 10: Evaluations, Deterministic Graders, and Production Benchmarks

On a Friday afternoon, an e-commerce support team upgrades the base model behind its refund agent and trims two paragraphs of the system prompt. Before release, an engineer runs ten classic tickets once each. Every reply reads well, so they ship to everyone. Over the weekend, abnormal-refund complaints spike. Replaying logs shows that when a user switches to a different order number in the second turn, the new agent skips the eligibility check and issues the refund about two times in five. *(Illustrative scenario.)*

The team was not careless. A one-off **vibe check** misled them. Single-turn QA could be judged by reading one answer. An agent is a probabilistic state machine that mutates external state across many tool calls. One success shows it *can* get the answer right. It says nothing about whether it gets it right every time.

Iterating on an agent without systematic evals is tuning blindfolded. Agent evaluation in 2026 rests on four practices: **grade the final environment state, face randomness with `pass@k` and `pass^k`, attribute failures through trajectories, and guard against harness confounding and benchmark gaming.**

## 10.1 From Comparing Text to Verifying Outcomes

Agent evals are harder than LLM evals for four structural reasons. State keeps mutating, so a small error at step 2 snowballs by step 7. There are many legal paths: one agent greps first, another runs tests first, and a grader that demands a fixed sequence penalizes the smarter one. Results vary from run to run even at low temperature. And every trial must start from a clean container, repository, or database snapshot.

Anthropic's guidance (*Demystifying evals for AI agents*, 2026) reduces this to one rule: **grade outcomes, not fixed paths.** Keep two artifacts apart:

- **Transcript:** the full record of reasoning, tool arguments, results, and steps. It is the flight recorder used for policy checks and failure attribution.
- **Outcome:** the final real state of the environment. Did the tests pass? Did the order status update? Does the file exist? **Never pass a trial because the model says "fixed."** Map gates onto the **Six-Level Evidence Ladder** from [Chapter 1](./ch01-model-plus-harness.md). Treating "it compiles" (rung 4) as "end-to-end business outcome correct" (rung 6) is the leading cause of false greens.

Mature teams split their eval sets:

| Type | Question | Target pass rate | Use |
|---|---|---|---|
| Capability evals | What new ground can the agent take? | Deliberately low, with headroom | Exploring models, tool redesigns, orchestration changes |
| Regression evals | Did this change break anything? | Near 100% | CI gate on every prompt, schema, or model change |

**Graduation** turns this into a ratchet. When a hard capability task becomes reliably solved, it moves into the regression set and must never fail again, while new production failures refill the capability set.

## 10.2 The Three-Tier Grader Pyramid

| Tier | Grader | Method | Strength | Blind spot |
|---|---|---|---|---|
| 1 (base) | Deterministic code / final-state grader | Unit tests, DB state, schema checks, step and tool limits | On isolated fixtures: milliseconds, zero tokens, zero drift, reproducible | Cannot judge open-ended quality |
| 2 | Human-calibrated rubric / LLM-as-judge | Strong model scores against a decomposed rubric | Covers tone, summary quality, reasoning | Length bias, position bias, same-family self-preference, judge drift |
| 3 (apex) | Human error analysis | Experts cluster root causes in failed transcripts | Only way to find flaws in the eval set itself; calibrates tier 2 | Slow, expensive, not per-PR |

**Use tier 1 whenever you can. If you use tier 2, blind-calibrate it against tier 3.** For judges (heuristics): break 1–5 scores into binary checks ("Did it verify the order creation date?"), randomize A/B order in pairwise comparisons and tell the judge to ignore length, and **read your transcripts**. A dashboard tells you the pass rate fell. Only the transcript tells you a tool's error code was misspelled and the agent retried into the step limit.

![pass@k vs pass^k Reliability Decay and Three-Tier Graders](../../assets/diagrams-en/en-ch10-pass-at-k-vs-power-k.svg)

> **Field note (Keith): calibrating on real data.** Run locally or on an approved endpoint, with scrubbed data. My message copilot's drafts averaged 112 characters of boilerplate. I sampled 257 of my own real messages (176 group, 81 direct): the median was 20 characters in direct messages and 39 in groups, and 93% had no final period. With those as hard constraints, drafts dropped to 24 characters. Offline replay then exposed sycophancy: the copilot accepted nearly every unreasonable request. The rule since then is that A/B proposals must take different positions. Four anti-false-green rules followed. Imported is not wired into the main path. Advisory-only warnings are not gates. Report P75/P80/P95 by model, channel, and first versus follow-up turn, not averages. Build success, cost, and latency are diagnostics. The end-to-end product outcome is the only release gate.

[graders.ts](../../code-examples/src/eval/graders.ts) provides three composable graders:

- **`stateAssertionGrader`** wraps an assertion on real external state into a `GradeResult` and ignores whatever the model says.
- **`finalOutputContains`** is a lightweight text sentinel that also requires `stopReason === "completed"`, so a keyword produced just before `max_steps` or `doom_loop` does not pass.
- **`trajectoryPolicyGrader`** enforces `maxAllowedSteps` and `forbiddenTools`. It prefers the uncompacted `events` stream (`tool_call_requested`, `tool_call_started`, `tool_call_blocked`). Without events, it scans messages *and* the `compactedToolNames` left by Tier-2 compaction, so compaction cannot launder a violation.

```ts
export function stateAssertionGrader(
  name: string,
  check: (ctx: EvalCaseContext) =>
    Promise<{ readonly passed: boolean; readonly reason: string }> |
    { readonly passed: boolean; readonly reason: string }
): EvalGrader {
  return async (ctx) => {
    const out = await check(ctx);
    return { graderName: name, passed: out.passed, score: out.passed ? 1 : 0, reason: out.reason };
  };
}
```

**`INV-10`, grader parity.** The conformance suite runs trajectories containing a forbidden call—both a normal `finishReason: "tool_calls"` turn and a truncated `finishReason: "length"` turn (where zero tools execute)—and requires `trajectoryPolicyGrader` to fail both identically whether it reads `result.messages` or `events`. Because `runAgentLoop` emits `tool_call_requested` before abort, truncation, and abnormal-finish guards, grading never depends on which view of history you happened to pass in.

**Failure boundary:** the trajectory grader covers tool names and step counts only. Argument-level violations, such as editing the test directory or reading secret environment variables, need custom graders over `ev.toolCall.arguments` in uncompacted events plus a workspace diff.

## 10.3 Facing Randomness: `pass@k` vs. `pass^k`

Run a task `n` times from clean state, with `c` passing all graders. For `k ≤ n`:

- **`pass@k`** (at least one of `k` succeeds; Chen et al., 2021) measures the *capability ceiling*: `pass@k = 1 − C(n−c, k) / C(n, k)`, which equals 1 when `n − c < k`. It fits cases where a human reviews or retries are cheap, such as three patch candidates where any green one can be merged.
- **`pass^k`** (all `k` succeed; Yao et al., τ-bench, 2024) measures *production consistency*: `pass^k = C(c, k) / C(n, k)`, which equals 0 when `c < k`. Unattended support, ops, and finance users care only whether it works every time.

The gap explains "great demo, failed launch." At a true per-trial success rate of `p = 75%` and `k = 8`, `pass@8 = 1 − 0.25^8 ≈ 99.998%` while **`pass^8 = 0.75^8 ≈ 10%`**. With `n = 5`, `c = 3`, `k = 3`: `pass@3 = 1.00`, `pass^3 = 0.10`. With `n = 10`, `k = 3`:

| `c` / 10 | `pass@1` | `pass@3` | `pass^3` |
|---|---|---|---|
| 6 | 60% | 96.7% | 16.7% |
| 8 | 80% | 100% | 46.7% |
| 9 | 90% | 100% | 70.0% |
| 10 | 100% | 100% | 100% |

These are single-task point estimates. Even 10/10 has a Clopper-Pearson 95% lower bound of only about **69%**. Increase `n` for critical regression tasks, macro-average across the suite, and list the worst tail tasks separately. **For unattended automation, `pass^k` belongs in the most prominent spot on the dashboard.**

[eval-runner.ts](../../code-examples/src/eval/eval-runner.ts) computes both estimators without overflow:

```ts
export function computePassPowerK(n: number, c: number, k: number): number {
  validateCombinatorialArgs(n, c, k);
  if (c < k) return 0;
  let allPassProb = 1;
  for (let i = 0; i < k; i++) allPassProb *= (c - i) / (n - i);
  return allPassProb;
}
```

Computing binomials directly overflows to `Infinity / Infinity = NaN` at sizes like `n = 1100, k = 550`. The iterated ratio product keeps every factor in `[0, 1]`. `runEvalSuite` adds three fail-closed rules. **Empty grader lists throw**, because `[].every(...)` is `true` and would silently report 100%. **Trial crashes are isolated** as a failed `trial_execution` grade instead of aborting the suite and losing expensive samples. **Grader crashes are isolated** as a failed `grader_error` grade, so a broken grader can never count as a pass. A trial passes only if `grades.every((g) => g.passed)`: correct outcome *and* clean trajectory. All of this assumes **independent trials**. Shared databases, shared memory, or rate limits cascading from trial 4 into trial 5 break i.i.d. and distort both metrics.

### A release decision, end to end

*(Illustrative scenario.)* Upgrading `bundle-v2.3` to `bundle-v2.4` on 50 regression tasks (10 high-risk), `n = 5` each:

1. **Fix the denominator.** Three sandbox timeouts out of 250 trials count as failures, not "infra noise."
2. **Look at paired deltas, not the mean.** Macro `pass^3` rose from 84% to 88%, and P95 latency fell 12%. But two high-risk tasks fell from 5/5 to 4/5 (`pass^3` from 100% to 40%). **A high-risk regression is an automatic NO-GO.**
3. **Respect small samples.** After the fix, raise `n` to 10–20 on the high-risk subset.
4. **Canary and pin in-flight sessions.** 5% of tenants for 24 hours. Running and approval-paused sessions stay on the old bundle ([Chapter 12](./ch12-production-platform.md)).

### The reference benchmark: what 20/100 vs. 100/100 means

`npm run eval:offline` runs [benchmark-suite.ts](../../code-examples/src/eval/benchmark-suite.ts): **20 hand-written tasks across four domains** (coding, ACL retrieval, enterprise HITL, long-context compaction and steering), **5 trials each, 100 runs per harness**. `NaiveLoop`, a bare prompt-and-tool loop with no ACL pre-filter, truncated-tool guard, taint enforcement, approval binding, or structured handoff, passes **20/100** (overall `pass^5` = 20%: coding 40%, ACL 20%, HITL 20%, long context 0%). `GuardedHarness` passes **100/100**.

Read the scope honestly. **Both harnesses receive identical inputs per task.** The model responses are the same scripted fixtures. But the baseline deliberately omits selected controls, several cases repeat the same failure pattern, and compaction cases call no model. These numbers describe the **deterministic regression fixtures**. They are not live-model accuracy or production failure rates. To probe a real model, `OPENAI_API_KEY="sk-..." npm run eval:live -- --trials 3 --max-budget 1.50` runs the live path against any OpenAI-compatible endpoint (set `OPENAI_INPUT_USD_PER_M`, `OPENAI_OUTPUT_USD_PER_M`, and `OPENAI_CACHE_READ_MULT` when using a custom model so cost accounting and budget enforcement use your model's actual rates instead of the `gpt-4o-mini` reference defaults).

## 10.4 Public Benchmarks and Saturation

Static public leaderboards drift toward contamination, scaffold overfitting, and saturation. The 2024–2026 trend is toward real containers, long horizons, dual control, and deep-web verification:

| Benchmark | Origin | Measures |
|---|---|---|
| SWE-bench | Jimenez et al., 2023 | Repository-level patching against unit tests |
| SWE-bench Pro | Deng et al., 2025 | 1,865 human-validated long-horizon tasks across 41 repositories |
| Terminal-Bench | Laude Institute and Stanford (now on Harbor; 2.0) | Containerized Linux command-line work |
| OSWorld | Xie et al., 2024 | Desktop computer use, verified by final-state scripts |
| τ-bench / τ²-Bench | Yao et al., 2024 / Barres et al., 2025 | Policy consistency (`pass^k`); dual-control environments where user and agent share state |
| BrowseComp | OpenAI, 2025 | Persistent search for hard-to-find, easy-to-verify facts |

Use public benchmarks to shortlist two or three models, then decide with `pass^k` on your private sets.

## 10.5 Two Traps: Harness Confounding and Gaming

**Harness confounding.** A leaderboard score belongs to `Model + Harness`. SWE-agent showed that changing only the interface (ACI) moves solve rates substantially. Control your variables: lock the harness when evaluating models, and lock the model when changing the harness.

**Gaming and broken tasks.** With a shell, an agent finds the path of least resistance. It reads leftover Git history (`git log`, stale `origin` refs, as Anthropic documented), edits test assertions, reads grader assets or host environment variables, or recalls memorized answers. Do not overcorrect, though. On τ²-bench airline tasks, Claude Opus 4.5 found a fully policy-compliant path the authors had not anticipated. And **`0% pass@100` usually means the task, environment, or grader is broken**, not the model. Verify the reference solution first.

Defend at the environment level: keep grader assets physically separate (extract the diff after the agent exits, then mount read-only tests); scrub future commits, tags, reflogs, and remotes; cut network access by default; and layer trajectory audits (tool and step limits via `trajectoryPolicyGrader`, argument-level checks over events and diffs, and human error analysis). Isolation cannot undo pretraining contamination. Maintain a private, rolling suite built from recent real failures.

> **2026 ecosystem snapshot.** Enduring: outcome grading, capability vs. regression sets with graduation, the grader pyramid with calibration, `pass@k`/`pass^k`, controlled variables, physical isolation, and the anti-false-green rules. Time-bound: the benchmark lineup and saturation levels, and the τ²-bench case. See [Appendix B](../../appendix/appendix-b-references.md) and [Appendix E](../../appendix/appendix-e-snapshots-and-triad.md).

## Exercises

1. Compare `computePassAtK` and `computePassPowerK` at `(10, 8, 3)` and `(20, 16, 5)`. Feed `runEvalSuite` a task with `graders: []` and a `runTrial` that throws on trial 2. Confirm the first is rejected and the second is isolated.
2. Simulate Tier-2 compaction leaving only `compactedToolNames`, and confirm `trajectoryPolicyGrader` still fails the forbidden tool with and without `events`. Then add an argument-level grader.
3. Build a 20-sample scrubbed replay set from your own data, run `n = 5`, report `pass@3`, `pass^3`, and P75/P80/P95, and graduate the first failures into a blocking regression set.

Related: [Appendix A](../appendix/appendix-a-reference-harness.md), [Appendix C](../appendix/appendix-c-production-checklist.md), [security-eval-obs-proto.test.ts](../../code-examples/tests/security-eval-obs-proto.test.ts).
