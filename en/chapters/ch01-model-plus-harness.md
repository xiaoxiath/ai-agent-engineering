# Chapter 1: From Model Races to Harness Engineering

At 2 a.m. on a Tuesday, two teams ship repository-level bug-fixing assistants built on the same model weights. Team A wraps the model in a multi-agent framework with seven role prompts and a dozen hand-drawn state transitions. The model invents file paths, loops on a failing command, and the roles trade tens of thousands of tokens of polite review without turning one test green.

Team B keeps an explicit loop a few hundred lines long, a minimal tool set, a machine-readable conventions file, and raw compiler and test output fed back after every edit. Within a week it is producing mergeable pull requests.

*(Illustrative scenario: every chapter-opening incident in this book is a composite teaching case distilled from common production failure modes, not a postmortem of any specific company. Empirical claims are tied to primary sources in [Appendix B](../../appendix/appendix-b-references.md).)*

Same model, very different outcomes. What decides whether an agent works in production is no longer a few points on a leaderboard. It is the deterministic system wrapped around the model. That is the thesis of this book:

> **Production agent = Model (probabilistic reasoning core) + Harness (single-session execution framework) + Control Plane (multi-session production governance).**

## 1.1 Why "Prompt + Heavy Framework" Fails in Production

Through most of 2024 and 2025, the prevailing intuition was that sufficiently expert-sounding prompts plus a framework for chaining, role-play, and state graphs would assemble a production agent. In practice that approach hit two walls.

The first wall was **treating a control problem as a copywriting problem**: rules like "never hallucinate file names" in the prompt, with no runtime checks on what the model actually did. SWE-Bench Pro (1,865 human-validated tasks across 41 repositories) shows frontier models losing a lot of ground on long multi-file work. Chroma Research's *Context Rot* study of 18 models shows accuracy degrading unevenly as input grows, well before the window is full.

The second wall was **frameworks hiding the real debugging surface**. With layers of chains, executors, and implicit templates in between, nobody can say exactly which bytes reach the model, and a step-9 failure turns into an investigation of framework callbacks. Anthropic's *Building effective AI agents* observes that the most successful implementations call model APIs directly and start from simple, composable patterns.

By 2026, practice had shifted to **harness engineering**: building constraints, feedback loops, repository-readable docs, and verification environments (OpenAI on Codex). Birgitta Böckeler (`martinfowler.com`) frames the harness in control-theory terms, as a control system around a probabilistic model with two sides:

- **Guides (feedforward)** narrow the search space before the model acts: small, unambiguous tool contracts, a repository-level `AGENTS.md`, explicit type boundaries, and permission allowlists.
- **Sensors (feedback)** return objective environment signals to the model after it acts: failing tests, type diagnostics, deterministic policy denials, and end-to-end checks.

The model is a powerful engine with no steering wheel, gauges, or brakes. The harness is the chassis, sensors, and anti-lock braking. SWE-agent's Agent-Computer Interface (ACI) showed that narrow tools and structured feedback alone substantially raise solve rates.

## 1.2 The Workflow vs. Agent Boundary

The most common mistake is **building an agent where one does not belong**. Anthropic and OpenAI draw the same line: workflow and agent differ in who owns control flow. Keep control flow, resource ceilings, and repeat reliability as separate dimensions.

- **Workflow (code owns control flow).** The path is fixed in code, and the LLM is a local operator. A fixed topology alone does not cap cost. Request limits, `maxTokens` budgets, and timeouts do.
- **Agent (the model owns control flow).** Code supplies a loop and tools. The model picks the next action from the last observation. Worth it only when the branches cannot be enumerated.

Misplaced autonomy costs three ways: tokens multiply (Anthropic's multi-agent research system uses about **15x** the tokens of chat); consistency collapses (τ-bench's `pass^k`, the chance all `k` trials succeed, is `p^k` under i.i.d. and decays geometrically); and every trajectory differs, so debugging needs full event logs and evals.

> **Rule of thumb:** if a problem fits a finite state machine or a deterministic flowchart, do not hand it to an agent. Pay for autonomous control flow only when intermediate states are unknown and convergence depends on environment feedback.

| Task profile | Recommended architecture | Why | Failure boundary |
|---|---|---|---|
| Complete rules, stable input (reconciliation, fixed ETL) | Deterministic code, no LLM | Milliseconds, zero tokens, reproducible | Cannot handle ambiguous language |
| Fixed steps, a few semantic nodes (ticket triage) | Workflow with local LLM operators | Budgets cap cost; nodes testable and cacheable | Branches explode under dynamic exploration |
| Clear goal, open path (multi-file bug fix) | Single agent with a thin harness | One shared context; self-corrects from real errors | Very long tasks degrade context |
| Parallel, decoupled read-only subdomains | Orchestrator plus read-only subagents | Isolates noisy context | Never let agents write shared code or state in parallel |
| Irreversible, compliance-critical writes | State machine, or agent proposal plus policy gate plus human approval | Irreversible release never rests on probability | A "be careful" prompt instead of a hard gate is a defect |

## 1.3 Three Layers: Model, Harness, Control Plane

Most prototypes never reach production because concerns with different lifecycles are tangled together: model calls, the tool loop, the approval database, and frontend streaming in one file.

![Three-Layer Production Agent Architecture](../../assets/diagrams-en/en-ch01-three-layer-architecture.svg)

1. **Model layer.** Structured `ModelRequest` in, structured `ModelResponse` (text, tool calls, usage) out. No vendor SDK types leak upward.
2. **Harness layer.** Everything deterministic needed to run one task well: the minimal loop ([Chapter 2](./ch02-minimal-agent-loop.md)), prefix stability and compaction ([Chapter 3](./ch03-context-and-kv-cache.md)), tool contracts and skills ([Chapter 4](./ch04-tools-aci-and-skills.md)), memory and sandboxes ([Chapters 5](./ch05-memory-and-filesystem.md)–[6](./ch06-sandbox-and-isolation.md)), and least-privilege gates mounted on hooks ([Chapter 9](./ch09-security-and-least-agency.md)). A harness must have no UI dependency and must be unit-testable in memory.
3. **Control Plane layer.** Grows on top once the agent serves many concurrent users: task isolation with `git worktree` ([Chapter 7](./ch07-multi-agent-and-worktrees.md)), event sourcing and resumption after approval pauses ([Chapter 8](./ch08-control-plane-and-durability.md)), tracing and budgets ([Chapter 11](./ch11-observability-and-economics.md)), multi-tenant policy and sandbox pools ([Chapter 12](./ch12-production-platform.md)), and protocol adapters such as MCP, ACP, and AG-UI ([Chapter 13](./ch13-open-protocol-stack.md)).

**Control plane vs. data plane.** As in Kubernetes and Envoy, the control plane handles orchestration, state convergence, lease fencing, and policy and quota distribution, off the hot path. The harness loop, sandbox runtime, and model gateway streaming path (Chapter 12) are the **data/execution plane**: hot paths at low latency.

**Failure boundary.** A one-off script needs no event store. *Architectural inference:* establish the boundaries early with lightweight types, and add control-plane modules only when approval pauses, concurrency, or multiple clients appear.

Two MIT-licensed projects show the split clearly (source analysis in Chapters 8 and 9; commit pins in Appendix B):

| Dimension | Single-session harness: `earendil-works/pi@cb45898` | Multi-session control plane: `pingdotgg/t3code@42444929` |
|---|---|---|
| Role | Thin execution kernel close to the model | Desktop/server control plane driving heterogeneous agent CLIs |
| Core and tools | Six-file loop; four orthogonal default tools (`read`, `write`, `edit`, `bash`) | Does not rewrite the loop; adapts runtimes behind a provider protocol |
| State and isolation | Append-only tree-shaped JSONL (`id` + `parentId`) | SQLite event sourcing with a transactional outbox; Git worktree isolation |
| Governance | No built-in permission prompts; exposes blocking extension hooks | Injects a TypeScript extension to take over approvals without patching the harness |

### Six Production Agent Archetypes

Bottlenecks differ by task shape (Chapter 14 classifies by interaction surface instead):

| Archetype | Where investment pays off | Non-negotiable defenses | Safe to skip |
|---|---|---|---|
| 1. Coding agent | Strong sensors (tests, types, builds), thin loop, worktree and checkpoint reversibility, high KV cache hit rate | OS-level sandboxing, independent test verification outside the loop, no editing test assertions | Vector RAG (filesystem plus `grep` is sharper), multi-role voting |
| 2. Deep research / knowledge retrieval | Orchestrator plus read-only parallel subagents, hybrid retrieval (BM25 + vectors + RRF), provenance | Document-level ACL pre-filtering, citation checks, a budget cap for ~15x fan-out cost | Write isolation, cross-session idempotency ledgers |
| 3. Enterprise transaction / FSM | Durable control plane (event sourcing, idempotency ledger, `reconcile()`), strongly bound approvals | Lethal-trifecta egress block, argument- and state-hash binding, `pass^k` gates | General code sandboxes, interactive PTYs |
| 4. Browser / computer-use | Accessibility-tree or CLI snapshots, shared-page `epoch` and `draining` co-driving state machine | Isolated login sandbox, egress allowlist, human takeover for CAPTCHA and payment, indirect-injection defense | Full-resolution screenshots every step |
| 5. Background SRE patrol | Event-driven, silent-unless-anomalous sentinels, disposable VMs with turn-end checkpoints, draft PR delivery | Monotonic `lease_epoch` against zombie writers, silence gating, hard stop-loss budgets | High-frequency polling heartbeats, always-on VMs |
| 6. Local-first personal assistant | Text-first Markdown memory, a lightweight local model proxy with budget caps and PII scrubbing, presence-tiered approval | No "low-privilege front end, full-privilege back end, unbounded remote control" confused-deputy structure; read-only isolation of external messages | Kubernetes replicas, distributed orchestration clusters |

The most common misfits: research-style vector memory in a coding agent, or a free-form bash loop wired to a refund API.

## 1.4 The Bitter Lesson and the Thin Harness

Each model failure tempts a patch: force `read_file` first, add a regex JSON repairer, hard-code a triage script. Such "thick harness" patches eventually run into Rich Sutton's *Bitter Lesson*: hard-coded human heuristics lose to methods that scale with computation.

The December 2026 preprint *Freehand: The Bitter Lesson Comes to Agent Harnesses* (`arXiv:2612.02442` v2; author-reported) carries this into harness design. With only a shell, a self-maintained memory file, and a live token/time/cost meter, it reports across 11 evaluations (five domains, three model families) an average **+5.1 percentage points** over first-party heavy harnesses at **45%** lower cost; heavy harnesses ran 17%–62% slower on a controlled subset. With weaker models, heavy harnesses win again: crutches for weak models, cages for strong ones.

Do not swing to "just give it bash." *Architectural inference:* complexity in a heavy coding agent splits into two layers.

- **Cognitive control (bad complexity, aimed at the model):** step-by-step SOPs, rigid timeouts, hard-threshold auto-compaction. Remove it.
- **Interaction and governance (good complexity, aimed at people and organizations):** structured diff review, fine-grained approvals, plan mode, worktree isolation, sandboxes, audit trails. Keep it and harden it.

The direction is **heavy outside, light inside**: invest in assets that gain value as models get stronger.

| Investment | Depreciation as models improve | Decision |
|---|---|---|
| Cognitive micro-management and brittle patches | Depreciates fast; becomes a liability | Delete, or demote to removable soft guidance such as `SKILL.md` |
| Verification environments and sensors | Appreciates | Invest heavily (Chapters [6](./ch06-sandbox-and-isolation.md), [10](./ch10-evals-and-benchmarks.md)) |
| Minimal contracts and context hygiene | Appreciates; drives cache hits | Invest heavily (Chapters [3](./ch03-context-and-kv-cache.md), [4](./ch04-tools-aci-and-skills.md)) |
| Deterministic security and audit | Never obsolete | Hold the line (Chapters [8](./ch08-control-plane-and-durability.md), [9](./ch09-security-and-least-agency.md), [11](./ch11-observability-and-economics.md)) |

The same law applies to repository instruction files themselves—what this book calls **prompt decay**. In its December 2026 playbook on long-running autonomous sessions (Appendix B), Anthropic listed legacy rules that newer models often no longer need, each for a distinct reason: hand-maintained folder trees go stale while the model reads the code directly; `"Think hard"` or `"be thorough"` is now controlled by the effort level; all-caps `IMPORTANT`/`MUST` directives are applied too widely (keep the rule as a normal sentence); step-by-step SOPs belong in skills when a real procedure is needed; workarounds for months-old model mistakes may no longer reproduce; and formatting rules belong in linters or hooks. Keep only repository-undiscoverable invariants and exact test commands in `AGENTS.md`/`CLAUDE.md`, move deterministic checks to linters, hooks, and CI, and audit stale instructions on every model upgrade (for example, Claude Code's `/doctor prompt-audit` snapshot command).

Thin never means unguarded. Simon Willison's **lethal trifecta** (private data, untrusted content, an outbound channel) enables silent exfiltration via indirect injection, and OWASP's Agentic Top 10 (2026) runs from goal hijack (ASI01) to rogue agents (ASI10). Permission checks, taint policy, and sandboxing must stay in deterministic code.

> **Field note (Keith): the Six-Level Evidence Ladder.**
> `Edited locally ≠ committed ≠ CI green ≠ build succeeded ≠ preview loads ≠ works on real devices for real users.`
> An agent's favorite failure: change two lines, pass a self-written test, report "fixed." Never let an earlier rung stand in for a later one.

## 1.5 Pinning the First Contract in Code

The zero-dependency TypeScript harness in `code-examples/` fixes the layer boundaries in [types.ts](../../code-examples/src/core/types.ts) and [mock-provider.ts](../../code-examples/src/core/mock-provider.ts):

```ts
export interface ModelProvider {
  readonly name: string;
  generate(request: ModelRequest, signal?: AbortSignal): Promise<ModelResponse>;
}

export type StopReason =
  | "completed" | "truncated" | "max_steps" | "doom_loop"
  | "budget_exceeded" | "hook_aborted" | "aborted"
  | "interrupted_for_approval" | "error";
```

The single-method `ModelProvider` keeps the harness vendor-independent. `finishReason` separates `"stop"`, `"tool_calls"`, `"length"`, `"content_filter"`, and `"error"`, so truncation is never mistaken for success, and the control plane dispatches on the nine-state `StopReason` instead of parsing exception strings.

Three other contract decisions matter later on:

- **`TokenUsage`** defines `inputTokens` as total normalized input (`uncached + cacheRead + cacheWrite`) and splits out `cacheReadTokens`, `cacheWrite5mTokens`, and `cacheWrite1hTokens`. Under Anthropic's published pricing, cache reads cost 0.1x base input, while 5-minute and 1-hour writes cost 1.25x and 2x. `missing` marks absent telemetry fail-closed.
- **`ToolCall.rawArgumentsError`** makes malformed JSON recoverable; **`Message.offloadedPath`** keeps disk pointers through compaction.
- **`Message.provenance`** separates `trusted_user` from `untrusted_external`. On its own it does not stop exfiltration. It needs fail-closed marking of untrusted output plus monotonic taint carry-over (`taintedPrivateData`, `compactedToolNames`) across compaction (Chapters 3 and 9).

`ScriptedModelProvider` replays scripted turns and deep-copies each request into `recordedRequests` with `structuredClone`, so tests can assert tool order and `toolCallId` pairing offline. `OpenAICompatibleProvider` implements the same interface over native `fetch` and never rewrites an upstream `length` or `content_filter` into `"tool_calls"`. It is a non-streaming teaching baseline. Production should pass native protocols through (Chapter 12). Mocks verify harness logic, not model capability ([Chapter 10](./ch10-evals-and-benchmarks.md)).

## 1.6 Roadmap

The rest of the book grows from these contracts: the kernel (Chapter 2, `src/core/`), context and tools (3–4), memory and sandboxes (5–6), the multi-session control plane (7–8), security, evals, and observability (9–11), the production platform (12), and protocols, interaction, and case studies (13–16).

> **2026 ecosystem snapshot.** Enduring: the workflow/agent boundary, three-layer decoupling, guides plus sensors, heavy-outside/light-inside, prompt-decay audits on model upgrades, deterministic trifecta blocking, and the evidence ladder. Time-bound: *Freehand* figures, Claude Code's Dec 2026 `/doctor prompt-audit` command, cache pricing multipliers, the `pi` and `t3code` commit pins, MCP `2026-07-28`, and OWASP Agentic Top 10 (2026). See [Appendix B](../../appendix/appendix-b-references.md) and [Appendix E](../../appendix/appendix-e-snapshots-and-triad.md).

## Exercises

Run from `code-examples/` and keep `npm test` green.

1. In [core-and-context.test.ts](../../code-examples/tests/core-and-context.test.ts), script `finishReason: "content_filter"` and assert `stopReason === "error"`.
2. Assert that duplicate tool names throw `Duplicate tool registration`, and that `[zeta, alpha]` plus a deferred tool reach the model as exactly `["alpha", "zeta"]`.
3. Change `"truncated"` to `"completed"` in [agent-loop.ts](../../code-examples/src/core/agent-loop.ts): typecheck and build pass, `npm test` fails. Compiling is not behaving.

See also: [Appendix A: Reference Harness](../appendix/appendix-a-reference-harness.md) and [Appendix C: Production Checklist](../appendix/appendix-c-production-checklist.md).
