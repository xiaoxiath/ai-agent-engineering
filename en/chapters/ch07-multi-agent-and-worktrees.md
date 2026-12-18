# Chapter 7: Multi-Agent Orchestration, Subagents, and Git Worktrees

Three workers implement an order export. The server worker renames `createdAt` to `created_at`. The client worker keeps reading the original field. The test worker replaces a partially edited route and loses an authorization check. Putting each worker on a separate branch would have saved the route edit. The field mismatch could still have merged cleanly. *(Illustrative scenario.)*

There are two failures here. Concurrent writers can overwrite each other's files. Independent decision makers can also invent incompatible contracts. Separate working directories solve the first problem. Assign one owner to the shared contract before work begins to solve the second.

## 7.1 Decide what can run in parallel

Cognition's *Don't Build Multi-Agents* describes the cost of splitting implicit decisions across isolated contexts. Anthropic's research system illustrates the benefit of dividing a large search across fresh contexts. The results make sense together once you identify what each worker has to share.

| Decision | Broad, read-only investigation | Coupled implementation or transaction |
|---|---|---|
| Can you partition the task? | By source, directory, or independent hypothesis | Later steps depend on decisions made earlier |
| What crosses the boundary? | A small report with evidence | Types, invariants, migrations, and partially updated state |
| What limits one agent? | Irrelevant intermediate results crowd out useful evidence | A continuous history helps preserve assumptions |
| What does parallelism cost? | Repeated prompts, tool calls, and synthesis | The same costs plus integration and rework |
| Who decides? | A coordinator checks and combines reports | One owner orders the writes |

Keep three numbers from Anthropic's study attached to their baselines. An Opus 4 lead with Sonnet 4 workers scored 90.2% higher than a single Opus 4 on an internal research evaluation. In a separate BrowseComp analysis, token use explained about 80% of performance variance. The system consumed roughly 15 times the tokens of an ordinary chat interaction. That last comparison says nothing about the cost ratio against a single research agent. See the [primary references](../../appendix/appendix-b-references.md) for the original evaluations.

A context window can lose retrieval accuracy well before it fills. Chroma's context experiments across 18 models help explain why delegating a noisy search can pay off. A known answer in two files rarely justifies a second full prompt and network round trip. Before dispatch, specify what the coordinator will do if two workers fail or return contradictory evidence.

## 7.2 Give investigators private contexts and narrow tools

A read-only subagent absorbs search noise in a private context. The parent keeps the evidence needed for the next decision. A good brief names a scope, exclusions, a return format with a length bound, and the evidence required for each claim. For the export incident, ask a `code_mapper` to trace the response field from serializer to route, exclude client code, and return three path-and-symbol pairs plus a `not_verified` list. Give a second investigator the client half. If they disagree, compare the actual serialized response with a consumer contract test before authorizing edits. Neither needs the other's search history.

The [dispatcher](../../code-examples/src/multi-agent/subagent-runner.ts) accepts a `SubagentBrief` with `role`, `task`, and optional `maxSteps`. Put the boundaries in the task text. The coordinator receives a typed report.

```ts
export interface SubagentReport {
  readonly role: string;
  readonly stopReason: string;
  readonly summary: string;
  readonly steps: number;
  readonly totalTokens: number;
  readonly provenance: "tool_output" | "untrusted_external";
  readonly errorMessage?: string;
}
```

Follow a brief through `runReadOnlySubagents`.

1. Before making a model request, the dispatcher keeps only tools whose declared `sideEffect` equals `"read_only"`. An irreversible tool disappears from the model's inventory. The tool implementation must still restrict readable paths and tenant views. A declaration alone cannot enforce data access.
2. Workers claim successive brief indexes from a bounded pool. The default concurrency is four. Results go back into the original slots, so the caller can match reports to briefs even when they finish out of order.
3. Each `runAgentLoop` starts with one task message and a role-specific system prompt. The default step limit is six. The dispatcher passes the parent's hooks, event bus, workspace root, and abort signal, with `isRoot: false`. Nested calls remain visible to policy and accounting.
4. An already cancelled brief returns `aborted` without contacting the provider. Active loops receive the cancellation signal. Each worker catches errors per brief and records a failure in that slot. Successful siblings remain available.
5. The dispatcher bounds the summary with `truncateToolOutput`, using a default limit of 4,000 characters. A report includes usage and stop reason. Check both before interpreting a short answer as a complete investigation.
6. If `parentTainted` is set, the initial task inherits `untrusted_external`. A completed report carries that provenance if the parent was tainted or the child saw untrusted messages. Summarizing external content must never upgrade its authority.

> **Engineering note:** Start with one level of delegation and three to six concurrent workers. These are operating limits for a coordinator to enforce. The sample pool bounds concurrency within one dispatch. For hundreds of items, use a batch job with explicit progress and retry rules. A lower-cost model may handle retrieval while a stronger model resolves conflicting evidence. Measure the total cost of an accepted result, including verification.

## 7.3 Give each writer a fixed base

Use parallel writers for independent service changes, tests in separate modules, or alternative solutions to the same bug. For alternatives, choose one candidate. Combining every passing patch can undo the very independence that made the comparison useful.

Git worktrees share an object database while giving each worker a checkout, index, and dedicated branch. Each checkout still consumes time and disk proportional to its contents. Consider sparse checkout for large repositories. Reuse a protected package store or a prepared image instead of repeating a full dependency installation in every directory.

The [GitWorktreeCoordinator](../../code-examples/src/multi-agent/worktree-coordinator.ts) resolves `baseRef` with `git rev-parse --verify` at creation. It passes the resulting `baseSha` to `git worktree add -b` and returns it in a `WorktreeHandle`. If all workers must start from the same revision, resolve it once and pass that commit to each creation. Resolving a moving branch separately can give two workers different starting points.

`makeUniqueSlug` rejects empty identifiers and replaces unsupported characters. When replacement changes the trimmed identifier, it appends eight hexadecimal characters from a SHA-256 digest. This distinguishes `worker 1` from `worker-1`. Git receives an argument vector through `execFile`. The helper preserves patch whitespace and sets a 16 MiB buffer limit. Treat an oversized diff as an incomplete review.

Suppose the worker commits the server change, stages the serializer, edits the route again, and leaves a new test untracked. A plain `git diff` misses most of that work. The coordinator starts its review here.

```ts
const trackedDiff = await runGit(handle.worktreePath, ["diff", handle.baseSha]);
const untrackedRaw = (
  await runGit(handle.worktreePath, ["ls-files", "--others", "--exclude-standard"])
).trim();
if (!untrackedRaw) return trackedDiff;
```

The first command compares the current tracked contents to the original commit. It captures the net effect of committed, staged, and unstaged edits even after the worker moves its own `HEAD`. The second lists nonignored untracked paths. The rest of `diff(handle)` adds a `+++ untracked:` line for each. Those lines contain filenames only. Read the files and include their contents in the reviewed candidate before testing, archiving, or merging it.

> **Scope boundary:** Worktrees isolate concurrent edits. The common repository still holds configuration, hooks, refs, and objects. Protect that metadata and run untrusted builds inside a [sandbox](./ch06-sandbox-and-isolation.md), or use isolated clones within the execution boundary. Sharing a database, port, or writable dependency cache can also reintroduce interference outside the checkout.

### Finish the lifecycle

Archive the candidate, new files, and test logs before destroying a failed checkout. `cleanup` attempts `git worktree remove --force` and then `git branch -D` in separate error handlers. A failed removal still permits an attempt to delete a leftover branch. If both fail, the method reports the removal error. Branch deletion can succeed after an earlier partial cleanup. Check actual repository state during reconciliation.

A process terminated with `SIGKILL` never reaches its cleanup handler. Periodically compare leases and expiration times with live worktrees and `agent-worker/*` branches. Git's prune operation handles stale administrative records for missing directories. An abandoned directory that still exists needs an explicit owner and reclamation decision.

## 7.4 Assign control and acceptance separately

An orchestrator can dispatch specialists and keep responsibility for the final answer. A handoff transfers the conversation itself. This distinction determines whose policy applies next and which history the recipient needs.

| Pattern | Who controls the next step? | Context and user interaction |
|---|---|---|
| Subagent | Parent | Private window, report to parent |
| Handoff | Receiving specialist | Usually inherits history through an optional input filter and speaks directly |
| Team or swarm | Coordinator and members | Independent windows linked by a board or messages, with explicit user-facing roles |
| Skill | Existing agent | Loads instructions on demand into its own context |
| Router | Classifier or workflow | Forwards selected input to one or more destinations, usually with upstream synthesis |

A refund inquiry with a clear owner suits a handoff. A request that spans shipping and invoicing can bounce between specialists. Keep one coordinator with discoverable tools and skills in that case. Inside one application, ordinary calls and typed state transfer suffice. Use [A2A](./ch13-open-protocol-stack.md) when independent systems must advertise capabilities and exchange tasks across a trust boundary.

For a generator-verifier loop, run compilers, tests, schema checks, or query-plan checks first. Give a model reviewer a fresh context, the candidate, and a concrete rubric for the remaining judgment. Return structured reasons for rejection. Cap revision rounds at two or three, impose a cost ceiling, and escalate unresolved disagreements. A vague request to improve the tone supplies no stable stopping rule. Real-world automation illustrates the cascade: when explaining why to cap nits and bound re-reviews in its December 2026 playbook (Appendix B), Anthropic noted that one PR went through **more than 50 rounds of automated review and fixes overnight** as review feedback kept triggering new commits and follow-up reviews. Bound automated review-fix loops with incremental diff-only re-review, review instructions that cap low-severity nits (such as at most five in the playbook example), and a hard round limit enforced by orchestration logic.

Watch for **enforcement-scope drift** when one coordinator spawns remote worker threads. In the same December 2026 playbook, Claude Code `Projects` (beta) cloud threads read root `CLAUDE.md` but do **not** load repository `.claude/settings.json` `deny` rules or hooks—even though local and single-repo cloud sessions do (threads can optionally run locally when repo rules and hooks must apply). Scope project-level secrets and allowed hosts to what is safe for *every* thread, and rely on uniform remote PR CI, `CODEOWNERS`, and required branch protection as the final merge gate ([Chapters 9](./ch09-security-and-least-agency.md) and [15](./ch15-case-coding-agent.md)).

## 7.5 Choose the smallest useful runtime

These trade-offs describe the edition's framework snapshot. Choose by the state transitions you need to inspect.

| Option | Strength | Reason to look elsewhere |
|---|---|---|
| Thin custom harness | Full control over prefixes, policy, and event ordering in any language | Team must own the loop |
| Pi | Small TypeScript core, extensions, branching JSONL history and headless RPC | Enterprise tenancy requires an outer controller |
| Claude Agent SDK | Reusable coding loop, hooks and MCP | Tight model ecosystem coupling |
| OpenAI Agents SDK | Python or TypeScript handoffs, guardrails and serializable approval state | Complex durable graphs need more machinery |
| LangGraph | Explicit Python or TypeScript graphs, checkpoints and interrupts | Excess structure for a single loop |
| Mastra | TypeScript workflows, suspension and observability | Less natural for Python teams |
| Vercel AI SDK | TypeScript model and streaming primitives | Supply your own orchestration and scheduler |
| Google ADK | Code-first coordination and A2A integration | Integration overhead for small local jobs |
| Pydantic AI | Typed Python contracts and dependency injection | Graph persistence may need separate components |

> **Field note (Keith):** Independent read-only reviews by different model families found edge cases that repeated self-review missed. Several personas on one model often shared a blind spot. In another project, three writers independently chose different field names and error codes. Integration took longer than sequential implementation. Freeze shared types, package manifests, and migrations under one owner. Give writers explicit file ownership and a common exclusion list. Run a single acceptance suite against the integrated result.

---

## Verify Locally & References

- Exercise read-only subagent concurrency, fault isolation, and real `git worktree` diffs in [`sandbox-multiagent-runtime.test.ts`](../../code-examples/tests/sandbox-multiagent-runtime.test.ts): `cd code-examples && npm ci && npm test`
- Continue to [Chapter 8: Control Plane, Event Sourcing, and Durable Execution](./ch08-control-plane-and-durability.md) · Canonical sources: [Appendix B (150 Primary References)](../../appendix/appendix-b-references.md)
