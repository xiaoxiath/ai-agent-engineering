# Appendix A: Reference TypeScript Harness Index

The companion [`code-examples/`](../../code-examples/README.md) repository is a progressive, **zero-third-party-runtime-dependency** TypeScript reference implementation (requiring only Node.js `>= 22`, plus `typescript` and `@types/node` at development time). It ships **~25,800 lines of TypeScript** (`25,000+` LOC), **85 automated tests** across 13 test files, a **12-invariant Fail-Closed Conformance Scorecard**, a **20-task offline comparison benchmark**, **4 standalone failure repros**, **5 offline end-to-end demos**, an optional live-API demo (`demo:live`), a zero-code local-first assistant template, and a PostgreSQL 17 durable-execution schema.

---

## Quick Verification Commands

```bash
git clone https://github.com/xiaoxiath/ai-agent-engineering.git
cd ai-agent-engineering/code-examples
npm ci
npm run typecheck         # Strict TypeScript check (strict + noUncheckedIndexedAccess)
npm test                  # Build and run all 85 automated tests
npm run test:conformance  # 12/12 Fail-Closed Harness Conformance Scorecard (INV-01..INV-12)
npm run eval:offline      # 20-task x 5-trial comparison: GuardedHarness 100/100 vs NaiveLoop 20/100
npm run demo:minimal      # Ch. 2: 44-line zero-abstraction starter loop
npm run demo:interaction  # Ch. 14: multi-client approval race, epoch takeover, SecretRef & Canvas conflict
npm run demo:coding       # Ch. 15: Coding Agent (EventStore + PolicyHook + pass^3=1 + independent verify)
npm run demo:enterprise   # Ch. 16: Enterprise refund HITL checkpoint reload + cross-instance idempotency
npm run demo:mcp-lab      # Ch. 13/16: Zero-mock loopback HTTP MCP server restart + _to-clean/ staging
```

Optional live OpenAI-compatible runs (both `demo:live` and `eval:live` honor `OPENAI_INPUT_USD_PER_M`, `OPENAI_OUTPUT_USD_PER_M`, `OPENAI_CACHE_READ_MULT`, and `MAX_BUDGET_USD`; set custom rates if not using default `gpt-4o-mini` reference pricing):

```bash
OPENAI_API_KEY="sk-..." npm run demo:live
OPENAI_API_KEY="sk-..." OPENAI_MODEL="custom-model" \
  OPENAI_INPUT_USD_PER_M="1.00" OPENAI_OUTPUT_USD_PER_M="4.00" \
  npm run eval:live -- --trials 3 --max-budget 1.50
```

---

## Chapter-to-Source Mapping

| Chapters | Reference Modules (`code-examples/`) | Verified Invariants & Capabilities |
| :--- | :--- | :--- |
| **[Ch. 1–2](../chapters/ch01-model-plus-harness.md)** | [`src/core/types.ts`](../../code-examples/src/core/types.ts), [`events.ts`](../../code-examples/src/core/events.ts), [`hooks.ts`](../../code-examples/src/core/hooks.ts), [`steering-queue.ts`](../../code-examples/src/core/steering-queue.ts), [`agent-loop.ts`](../../code-examples/src/core/agent-loop.ts), [`mock-provider.ts`](../../code-examples/src/core/mock-provider.ts), [`minimal-50-line-loop.ts`](../../code-examples/src/examples/minimal-50-line-loop.ts) | 44-line starter loop, production loop kernel, explicit 9-state `StopReason`, `INV-01` abnormal `finishReason` zero-tool guard, `INV-02` zero-orphan abort/doom-loop pairing, two-phase authorization, `SteeringQueue` + `onTurnEnd` stop hook, Layer-1.5 error classification (413 precedence), OpenAI-compatible HTTP provider with `reasoning_content` passthrough |
| **[Ch. 3](../chapters/ch03-context-and-kv-cache.md)** | [`src/context/context-manager.ts`](../../code-examples/src/context/context-manager.ts), [`compactor.ts`](../../code-examples/src/context/compactor.ts) | `INV-03` deterministic KV-cache prefix hash (`PrefixStabilityGuard`), conservative CJK token estimation, two-tier compaction preserving tool pairing, monotonic taint metadata, and multi-round structured handoff |
| **[Ch. 4](../chapters/ch04-tools-aci-and-skills.md)** | [`src/tools/registry.ts`](../../code-examples/src/tools/registry.ts), [`ptc-runner.ts`](../../code-examples/src/tools/ptc-runner.ts), [`workspace-tools.ts`](../../code-examples/src/tools/workspace-tools.ts), [`task-quota-guard.ts`](../../code-examples/src/tools/task-quota-guard.ts), [`src/skills/skill-loader.ts`](../../code-examples/src/skills/skill-loader.ts) | Poka-Yoke validation, deferred `tool_search` / `tool_invoke` with fail-closed `authorizeTarget`, `ProgrammaticToolBridge` (`allowedCallers` + shadow taint), `realpath` + dangling-symlink workspace confinement, zero-`await` `TaskQuotaGuard` (20-caller concurrency, soft rejection, unknown reconciliation), `SKILL.md` / `AGENTS.md` loader |
| **[Ch. 5](../chapters/ch05-memory-and-filesystem.md)** | [`src/memory/memory-store.ts`](../../code-examples/src/memory/memory-store.ts), [`hybrid-search.ts`](../../code-examples/src/memory/hybrid-search.ts) | File-first `MarkdownMemoryStore` with atomic append, taint write gate, fail-closed `validUntil`, `INV-04` single-pass document-level ACL pre-filtering, BM25 IDF isolation, positive-filtered RRF |
| **[Ch. 6](../chapters/ch06-sandbox-and-isolation.md)** | [`src/sandbox/sandbox-runner.ts`](../../code-examples/src/sandbox/sandbox-runner.ts) | `SandboxProvider` abstraction, command allowlist, `realpath` cwd confinement, scrubbed env (omits `HOME` by default), process-group `SIGKILL` timeout/abort, bounded output truncation |
| **[Ch. 7](../chapters/ch07-multi-agent-and-worktrees.md)** | [`src/multi-agent/subagent-runner.ts`](../../code-examples/src/multi-agent/subagent-runner.ts), [`worktree-coordinator.ts`](../../code-examples/src/multi-agent/worktree-coordinator.ts) | Context-isolated read-only subagent fan-out with concurrency cap and sibling fault isolation; real `git worktree` coordinator capturing committed + untracked changes against `baseSha` |
| **[Ch. 8](../chapters/ch08-control-plane-and-durability.md)** | [`src/runtime/file-lock.ts`](../../code-examples/src/runtime/file-lock.ts), [`event-store.ts`](../../code-examples/src/runtime/event-store.ts), [`durable-runner.ts`](../../code-examples/src/runtime/durable-runner.ts), [`immutable-callback.ts`](../../code-examples/src/runtime/immutable-callback.ts) | POSIX Lamport Bakery lock (unique UUID tickets + PID liveness), monotonic JSONL `EventStore`, atomic checkpoints, `INV-09` injective `(tenantId, key)` cross-session idempotency + fail-closed `reconcile` + `decideRevisionAction` (`A→B→A` drift), `freezeCallback` write-once immutable callbacks with strict RFC 8259 JSON profile |
| **[Ch. 9](../chapters/ch09-security-and-least-agency.md)** | [`src/security/policy-engine.ts`](../../code-examples/src/security/policy-engine.ts), [`tool-pinning.ts`](../../code-examples/src/security/tool-pinning.ts) | Fail-closed tool registry, `INV-06` monotonic Lethal Trifecta egress block, `INV-07` single-use bound `ApprovalGrant` (args hash, TTL, state hash), `INV-08` MCP SHA-256 TOFU tool pinning |
| **[Ch. 10](../chapters/ch10-evals-and-benchmarks.md)** | [`src/eval/graders.ts`](../../code-examples/src/eval/graders.ts), [`eval-runner.ts`](../../code-examples/src/eval/eval-runner.ts), [`benchmark-suite.ts`](../../code-examples/src/eval/benchmark-suite.ts) | Deterministic `stateAssertionGrader`, `INV-10` trajectory grader parity (messages vs events), `grader_error` isolation, overflow-safe `pass@k`/`pass^k`, 20-task deterministic harness comparison |
| **[Ch. 11](../chapters/ch11-observability-and-economics.md)** | [`src/observability/telemetry.ts`](../../code-examples/src/observability/telemetry.ts), [`cost-tracker.ts`](../../code-examples/src/observability/cost-tracker.ts) | OTel GenAI (`gen_ai.*`) spans with privacy-by-default & multi-session isolation, normalized Anthropic usage + 5m/1h TTL split, `INV-05` `BigInt` picodollar ledger & fail-closed missing telemetry |
| **[Ch. 12](../chapters/ch12-production-platform.md)** | [`src/gateway/model-gateway.ts`](../../code-examples/src/gateway/model-gateway.ts), [`bounded-request-body.ts`](../../code-examples/src/gateway/bounded-request-body.ts) | Zero-dep `node:http` native passthrough gateway: `StickyAffinityRouter` (HRW + ZDR), `INV-11` `PRE_COMMIT`/`COMMITTED` SSE state machine, wire-byte HTTP 413 guard (0 upstream calls locally, 0 failover on upstream 413), client abort propagation |
| **[Ch. 13](../chapters/ch13-open-protocol-stack.md)** | [`src/protocols/mcp-stateless-http.ts`](../../code-examples/src/protocols/mcp-stateless-http.ts), [`mcp-http-server.ts`](../../code-examples/src/protocols/mcp-http-server.ts), [`ag-ui-stream.ts`](../../code-examples/src/protocols/ag-ui-stream.ts) | `INV-12` MCP `2026-07-28` stateless HTTP handler (Base64 `Mcp-Name`, `-32020`/`-32022`), zero-mock loopback HTTP MCP server/client (DNS rebinding guard, `maxBodyBytes`), AG-UI 1.0 `${seq}:${frameIndex}` replay buffer & evicted snapshot boundary |
| **[Ch. 14](../chapters/ch14-agent-interaction-engineering.md)** | [`src/interaction/`](../../code-examples/src/interaction/contracts.ts) (6 modules) & [`interaction-agent-demo.ts`](../../code-examples/src/examples/interaction-agent-demo.ts) | Five IOM objects, idempotent command queue, 4-state atomic approval lifecycle + `createInteractionExecutionHook`, out-of-band `SecretRef`, `SharedResourceControl` (`draining`/`epoch`/`domRefVersion`), `UiIntentPort`, versioned Canvas anti-ABA edits, `ui-projection.ts` L0–L3 visibility & anti-deception approval/delivery/inbox cards (`H01`–`H26`) |
| **[Ch. 15–16](../chapters/ch15-case-coding-agent.md)** | [`coding-agent-demo.ts`](../../code-examples/src/examples/coding-agent-demo.ts), [`enterprise-agent-demo.ts`](../../code-examples/src/examples/enterprise-agent-demo.ts), [`local-hygiene-mcp-demo.ts`](../../code-examples/src/examples/local-hygiene-mcp-demo.ts), [`mcp-server-cli.ts`](../../code-examples/src/examples/mcp-server-cli.ts) | End-to-end Coding Agent, Enterprise Refund HITL + idempotency, Zero-Mock Local Hygiene MCP Lab, standalone local MCP CLI |
| **Conformance & Cases** | [`src/conformance/harness-conformance.ts`](../../code-examples/src/conformance/harness-conformance.ts), [`cases/`](../../code-examples/cases/README.md) | 12 fail-closed conformance invariants (`INV-01`..`INV-12`) and 4 standalone runnable failure repro directories (`truncated-write-tool`, `acl-double-filter`, `cache-ttl-underbilling`, `tainted-checkpoint-replay`) |
| **Templates & Infra** | [`templates/local-first-assistant/`](../../code-examples/templates/local-first-assistant/AGENTS.md), [`infra/docker-compose.yml`](../../code-examples/infra/docker-compose.yml), [`infra/schema.sql`](../../code-examples/infra/schema.sql) | Zero-code Markdown personal assistant template; optional PostgreSQL 17 durable execution schema with non-superuser `agent_app` role and `lease_epoch` fencing |

---

## Scope Boundaries

- Default tests (85), conformance checks (12), offline benchmark (20 tasks), and 5 offline demos use deterministic providers against **real local filesystems, subprocesses, `git worktree`, cross-process file locks, `node:http` gateways, OS process restarts, and loopback `127.0.0.1` HTTP MCP servers**.
- `LocalRestrictedSandbox` is intended for trusted repositories, **not** multi-tenant untrusted code execution; replace with Firecracker, E2B, or gVisor in multi-tenant production.
- Full 150 canonical primary-source references live in [Appendix B](../../appendix/appendix-b-references.md); multi-model adversarial review logs and ecosystem snapshots live in [Appendix E](../../appendix/appendix-e-snapshots-and-triad.md).
