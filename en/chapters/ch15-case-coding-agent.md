# Chapter 15: Case Study — Building a Production Coding Agent

A 20% discount turns a $100 purchase into a $120 bill. The repository contains a failing assertion and a function with one wrong operator. An agent changes the plus sign to a minus sign and announces that every test passed.

How would you tell whether the agent ran the tests? Searching the conversation for `ALL_TESTS_PASSED` seems reasonable until you open the test file. The success message appears in its source. A worker can put those words into the transcript simply by reading the file.

This chapter builds the acceptance decision around evidence collected after the agent stops. The example is deliberately small enough to account for every model call, tool execution, event, and fraction of a cent.

## 15.1 Reproduce the case

With Node.js 22 or later, run the following from the repository root. The [reference harness index](../appendix/appendix-a-reference-harness.md) lists the development dependencies. No model API key is required.

```bash
cd code-examples
npm ci
npm run demo:coding
```

The command builds and runs [coding-agent-demo.ts](../../code-examples/src/examples/coding-agent-demo.ts). Expect `passed: true`, `steps: 4`, `spanCount: 9`, `totalCostUsd: 0.011625`, `persistedEvents: 26`, and `evalPassPower3: 1`. The counters describe the last trial, while the evaluation score covers three trials. The [end-to-end test](../../code-examples/tests/end-to-end-cases.test.ts) checks the result, steps, spans, cost, score, and a positive persisted event count.

| Evidence class | What this exercise covers |
|---|---|
| Real execution | Temporary files, child processes, policy decisions, event persistence and readback, trace collection, cost arithmetic, and independent verification |
| Deterministic simulation | Four provider responses, their tool choices, the final answer, and all reported token usage |
| Outside scope | Live model reasoning, large repository changes, hostile code isolation, remote CI, deployment, and user acceptance |

Each `runSingleCodingTrial` creates a fresh workspace and a separate state directory. It writes three files. `AGENTS.md` requires running `run_tests` after changing `math.mjs`. The implementation adds `(price * pct) / 100` to the original price. The test in `math.test.mjs` asserts that `discountPrice(100, 20)` equals 80, then prints the success marker. A cleanup block removes both temporary directories after the trial.

The distinction between guides and sensors is useful here. A repository rule guides the next action. A failing assertion measures the result. A compiler, type checker, architecture lint rule, or integration test can serve the same purpose. When a repository has no repeatable check, build the smallest useful reproduction before granting an unattended worker a long repair budget.

## 15.2 Assemble a small agent-computer interface

A coding agent needs a way to locate evidence, inspect it, make a precise change, and test the result. Every overlapping command adds a schema and another choice. The demo registers three [workspace tools](../../code-examples/src/tools/workspace-tools.ts) through `createWorkspaceTools` and adds one test runner.

| Tool | Contract | Recovery signal |
|---|---|---|
| `read_file` | One-based line numbers, default window of 200 lines, output truncation parameter of 8,000 characters | Invalid or out-of-range requests return a specific diagnostic |
| `edit_file` | Replace one exact, nonempty occurrence of `oldText` | `[EDIT_FAILED]` tells the caller to reread or supply more context |
| `grep_files` | Literal matches, at most 30 hits with 140 characters of line text each | File and line identify the next bounded read |
| `run_tests` | Fixed Node executable and test file, five-second deadline | Exit code and combined output distinguish success from failure |

Search skips symbolic links, `.git`, `node_modules`, `dist`, and files over 256,000 bytes. Literal matching avoids running arbitrary backtracking expressions in the event loop. If the product needs regular expressions, use a bounded search process or a suitable linear-time engine.

`resolveSafeWorkspacePath` first verifies lexical containment, then resolves real paths. If the target is missing, `lstat` distinguishes a dangling symbolic link from an absent file. The parent directory must also resolve inside the workspace. These application checks leave a race between validation and use. Enforce isolation below the application for untrusted repositories.

Running a test executes repository code. It can write fixtures, caches, and arbitrary local files. The demo classifies `run_tests` as `write_local` and passes cancellation through to the [sandbox runner](../../code-examples/src/sandbox/sandbox-runner.ts).

```ts
const res = await sandbox.exec({
  command: process.execPath,
  args: ["math.test.mjs"],
  timeoutMs: 5000,
  signal: ctx.signal,
});
```

`LocalRestrictedSandbox` allows only `process.execPath` in this scenario. It checks the working directory, disables shell parsing, strips most environment variables, bounds combined output, and kills the POSIX process group on timeout or abort. Its `process_restricted` level assumes trusted local code. An unknown pull request needs the stronger [execution boundary](./ch06-sandbox-and-isolation.md) appropriate to the tenant, such as gVisor or a MicroVM.

## 15.3 Connect policy, persistence, and measurement

[loadAgentsContract](../../code-examples/src/skills/skill-loader.ts) reads repository instructions. [buildStablePrefix](../../code-examples/src/context/context-manager.ts) combines them with base instructions, orders tool definitions deterministically, and computes a prefix hash. The loop uses the resulting system prompt and sorts its registered definitions. Keep timestamps and changing task details out of this stable prefix. Enforce temporary restrictions through hooks.

The loop publishes to one [EventBus](../../code-examples/src/core/events.ts).

| Component | Responsibility in this run |
|---|---|
| [createPolicyHook](../../code-examples/src/security/policy-engine.ts) | Build the policy hook from the actual tool definitions |
| [SessionCostTracker](../../code-examples/src/observability/cost-tracker.ts) | Account for cache reads and writes and guard the next model call against a $0.50 budget |
| [GenAiTelemetryCollector](../../code-examples/src/observability/telemetry.ts) | Collect OpenTelemetry-style spans for the run, model calls, and tool executions |
| [JsonlEventStore](../../code-examples/src/runtime/event-store.ts) | Append events in a separate state directory and read them back by session ID |

The EventStore subscriber also retains the events in memory. `composeHooks` combines the policy and budget hooks for [runAgentLoop](../../code-examples/src/core/agent-loop.ts). A [ScriptedModelProvider](../../code-examples/src/core/mock-provider.ts) supplies the following sequence. The test runner and editor perform their work on actual files.

| Step | Tool activity and observation | Uncached input | Cache write | Cache read | Output |
|---|---|---:|---:|---:|---:|
| 1 | Run tests, observe 120 versus 80, then read the implementation | 200 | 1,000 | 0 | 60 |
| 2 | Replace the addition with subtraction | 500 | 0 | 1,000 | 70 |
| 3 | Run tests again and observe exit code zero | 250 | 0 | 1,400 | 40 |
| 4 | Return a final answer without requesting tools | 150 | 0 | 1,600 | 55 |

The policy hook prechecks the batch before any tool runs. At execution it checks authorization again, so a grant cannot expire unnoticed while another call runs. The first response requests two calls. The loop executes them sequentially. Count one root span, four model spans, and four tool spans. The first tool span reports an error. Removing that error from the trace would erase evidence that the original bug was reproducible.

The event count follows a different formula. Two lifecycle events bracket the run. Four steps each emit a step start, model call start, and model response. Four tool calls each emit a request, start, and completion. That gives `2 + 4 × 3 + 4 × 3 = 26`. The independent test below runs outside the loop and contributes no extra tool span.

### Reconcile the simulated bill

At $3 per million input tokens and $15 per million output tokens, the four rows yield the following charges.

| Category | Calculation in dollars | Cost |
|---|---|---:|
| Uncached input | 1,100 × 3 / 1,000,000 | $0.003300 |
| Five-minute write | 1,000 × 1.25 × 3 / 1,000,000 | $0.003750 |
| Cache read | 4,000 × 0.1 × 3 / 1,000,000 | $0.001200 |
| Output | 225 × 15 / 1,000,000 | $0.003375 |
| Total | Sum of the four charges | $0.011625 |

For a controlled comparison, set the simulated cache reads to zero while holding total input fixed. Normalized `inputTokens` already includes cached tokens. Those 4,000 tokens now cost $0.012000, raising the total to $0.022425. Adding them to the input again would double-count the change.

## 15.4 Verify the final state independently

After reading back the log, the host launches a fresh test process and reads the implementation directly from disk. The acceptance predicate in the demo is deliberately inspectable.

```ts
const independentVerifyOk =
  run.stopReason === "completed" &&
  independentVerify.exitCode === 0 &&
  independentVerify.stdout.includes("ALL_TESTS_PASSED") &&
  finalSource.includes("price - (price * pct) / 100");
```

A transcript containing the marker cannot satisfy the process and disk checks. The source check also makes this a fixture-specific grader. A mathematically equivalent rewrite may fail it. Conversely, a single example and a substring check cannot prove general correctness. Run hidden cases and flag weakened assertions, skipped tests, or hard-coded example values in the diff, and protect acceptance tests and gate scripts from silent weakening with three concrete locks (Anthropic Dec 2026 playbook, Appendix B): use `preToolUse` or deny rules to block or escalate in-session edits to `.claude/hooks/**`, `.claude/settings*.json`, `scripts/check.sh`, test suites, and evaluation configuration when fixing application logic; enforce `.github/CODEOWNERS` over `/.github/`, `/.claude/`, `/scripts/check.sh`, `/tests/acceptance/`, `/package.json`, and `/tsconfig.json` backed by **required branch protection rules** (without required reviews, `CODEOWNERS` does not stop a green PR from merging); and move deploy keys out of PR-accessible repo secrets into a protected deployment environment bound to the default branch.

[runEvalSuite](../../code-examples/src/eval/eval-runner.ts) repeats the task three times with `k = 3`. The [graders](../../code-examples/src/eval/graders.ts) combine `trajectoryPolicyGrader`, which allows at most six steps and forbids `shell_exec` and `rm_rf`, with `stateAssertionGrader` for the independent check. For `c` successful trials among `n`, the all-pass estimator is `C(c, k) / C(n, k)`. Three passing trials give `pass^3 = 1`. One failure would give zero even though `pass@3` would still be one.

The scenario's final `passed` also requires the last trial's persisted event count to match its in-memory count. This deterministic result demonstrates repeatable assembly. It supplies local evidence for a precommit decision. A commit, passing CI, a successful build, a working preview, and acceptance on real devices by real users each require separate evidence.

## 15.5 Choose the interaction mode

The following matrix describes production extensions beyond the scripted fixture. Keep the controls independent so a clarification cannot silently grant write access.

| Control | Mechanism | Invariant |
|---|---|---|
| Steering and continuation | [SteeringQueue](../../code-examples/src/core/steering-queue.ts) delivers `steer` at a safe boundary and `followUp` at natural completion | Preserve every tool call and result pair. Use cancellation for a hard stop |
| Plan Mode | Keep schemas stable and enforce read-only hooks and mounts | A proposed plan yields control for review before execution |
| Ask-User | Collect preferences through a host form or MCP elicitation | A preference cannot replace a single-use `ApprovalGrant` bound to the action |
| Autonomy and stopping | Select a permission level and use `onTurnEnd` with `stopHookActive` and a retry cap | Higher autonomy requires isolation. A reminder alone cannot enforce a test gate |

An adapter can intentionally deny a plan-exit call, preserve the proposal in a separate view, and return a paired tool result indicating review is pending. Another provider may support a native planning mode. Keep mode reminders near the tail of the conversation. Treat provider-specific tags as hints. An illustrative permission progression is `approval-required` < `auto-accept-edits` < `auto` < `full-access`. These are product policy labels, separate from the example's tool classifications. Evaluate which operations each mode actually permits.

## 15.6 Scale the review process

| Track | Workspace | Delivery gate |
|---|---|---|
| Interactive pairing | CLI or [ACP editor](./ch13-open-protocol-stack.md), local worktree and trusted runner | Show the diff, collect approvals, run checks, then offer a commit or pull request |
| Background repair | Issue or CI event, queued work, isolated [cloud sandbox](./ch12-production-platform.md) | Compile, lint, run hidden tests, scan the diff, and submit one reviewable candidate with evidence |

[GitWorktreeCoordinator](../../code-examples/src/multi-agent/worktree-coordinator.ts) anchors each candidate to `baseSha`. Inspect committed, staged, unstaged, and listed untracked files. Archive evidence before removing the checkout and deleting its branch separately. Shared Git metadata still needs protection. Give shared types and migrations one owner. Checkpoint before handoff and deduplicate pull request creation across retries.

> **Engineering note:** Keep terminal output off the transactional write path, cap slow-client buffering (8 MiB in one desktop design), and snapshot through hidden refs without disturbing the developer's index. Limit each change to one responsibility. Attach the failing command, passing log, trade-offs, residual risks, and revert steps. For high-throughput PR governance (Anthropic Dec 2026 playbook, Appendix B), split PRs into three independent roles: a fresh-context reviewer finds bugs, the working coding agent fixes them, and pre-existing deterministic rules (`CODEOWNERS` + required CI + branch protection) decide mergeability. When explaining why to cap low-severity nits and bound re-reviews, Anthropic noted that one PR went through **50+ rounds of automated review and fixes overnight** as review feedback kept triggering new commits and follow-up reviews. Keep a concise `REVIEW.md` that defines repo-specific failure severity, requires `file:line` evidence, flags pattern-level bugs, skips lockfiles/generated code/CI checks, and caps **Nits at 5** in the example instructions (note that Claude Code Review and `/code-review` auto-load merged `REVIEW.md` while raw GitHub Actions do not, instructions that relax review strictness require default-branch protection, and hard round caps plus incremental diff-only re-reviews must be enforced by orchestration logic). For trusted authors, Anthropic's team tiers human review by risk (none for small docs/copy once automated review and security checks pass; one reviewer—potentially the prompter—for ordinary product changes; two reviewers for the riskiest changes), keeping risky paths out of author self-selection. In GitHub's rules model, separate the three controls cleanly: `CODEOWNERS` assigns path ownership (listing two owners on one path still only requires *one* approval), branch rulesets or dedicated required checks enforce minimum reviewer counts (such as two approvals), and cross-family blind review ([Appendix E.2](../../appendix/appendix-e-snapshots-and-triad.md)) runs as a separate verification check. For interactive software, also inspect runtime state and errors, exercise visible controls, and capture key frames with reproducible input replay. Unit tests alone can miss a blank screen.

The [benchmark references](../../appendix/appendix-b-references.md) put this example in perspective. SWE-Bench Pro spans 1,865 tasks across 41 repositories. Terminal-Bench adds environment diagnosis. The unreviewed Freehand v2 preprint reports a 5.1 percentage point average gain and 45% lower cost across eleven settings (author-reported, relative to first-party harnesses), with heavier guidance winning again on weaker models. Reevaluate guidance when models change. A container benchmark rewards an isolated solution to a specified task. Pairing also has to accommodate changing requirements, interruption, and the cost of reviewing a patch. Share the execution core across interfaces and keep [production checks](../appendix/appendix-c-production-checklist.md) and human review even when a simpler loop wins.

---

## Verify Locally & References

- Run the full offline coding agent loop (with independent test verification and `pass^3 = 1`): `cd code-examples && npm ci && npm run demo:coding`
- Continue to [Chapter 16: Case Studies — Browser Co-Driving, Enterprise HITL, and Rollout](./ch16-case-browser-and-enterprise.md) · Canonical sources: [Appendix B (150 Primary References)](../../appendix/appendix-b-references.md)
