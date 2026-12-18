# Appendix C: Production Launch Security and Reliability Checklist

Use this checklist as a PR review and release gate before launching a new production agent or major capability upgrade. Each item is tagged by its verification layer so readers can distinguish what the local companion harness checks automatically from what belongs to your production deployment infrastructure:

- **`[Conformance: INV-xx]`** — verified automatically by `npm run test:conformance` ([`harness-conformance.ts`](../../code-examples/src/conformance/harness-conformance.ts)).
- **`[Tests]`** — verified by unit/integration tests in `npm test` ([`code-examples/tests/`](../../code-examples/README.md)).
- **`[Ops / Infra]`** — production deployment, infrastructure, or organizational control outside the in-process reference harness.

---

## 1. Harness Kernel and Context Stability (Chapters 1–3)

- [ ] **`[Ops / Infra]` Agent justified over deterministic workflow**: The task cannot be solved more reliably with plain code or a fixed multi-step workflow.
- [ ] **`[Conformance: INV-01, INV-02]` + `[Tests]` Hard loop ceilings and abnormal finish guards**: Loop enforces `maxSteps`, executes **zero** tools with paired error tool results on truncated `finishReason: "length"` (`INV-01`) as well as `content_filter` and `error` (`[Tests]`: `hardening-regression.test.ts`, `conformance-and-bench.test.ts`), pairs every unexecuted call on `doom_loop` (`INV-02`), and pairs mid-batch `AbortSignal` cancellations (`[Tests]`: `steering-and-gateway.test.ts`).
- [ ] **`[Tests]` + `[Ops / Infra]` Mid-run steering, Plan Mode isolation, and command Stop Hook contracts**: `steer` never injects mid-batch to break `tool_call ↔ tool_result` pairing (`[Tests]`); `onTurnEnd` stop hooks enforce explicit retry and timeout caps (`[Tests]`); Plan Mode is enforced by `preToolUse` hooks and read-only sandboxes without rewriting static tool prefixes (`[Ops / Infra]`); shell-based stop hooks translate test failures to the host's blocking exit code (e.g., `exit 2` with diagnostics on `stderr` and non-empty `stdout`) and run tests only inside isolated environments so local hooks never expose host credentials (`[Ops / Infra]`).
- [ ] **`[Conformance: INV-03]` + `[Ops / Infra]` KV Cache prefix discipline and prompt-decay audits**: System prompts, `AGENTS.md`/`CLAUDE.md`, and code-point sorted tool schemas contain zero per-turn timestamps or random UUIDs, with dynamic facts appended strictly at the tail (`INV-03`); on every model upgrade, audit and prune stale all-caps emphasis, hand-written folder trees, micro-SOPs, and linter-checkable rules, keeping only repository-undiscoverable invariants (`[Ops / Infra]`).
- [ ] **`[Tests]` Compaction budget with taint retention**: Long sessions apply bounded tool-output truncation/offloading and threshold-triggered structured compaction that preserves tool pairing, offloaded file pointers, and monotonic taint metadata.

## 2. Tools, Skills, and Memory Hygiene (Chapters 4–5)

- [ ] **`[Tests]` Poka-Yoke tool contracts**: Every tool validates required keys, rejects unknown keys and non-finite numbers, and returns actionable recovery guidance instead of raw stack traces.
- [ ] **`[Tests]` Tool scale & zero-`await` shared quotas**: Large catalogs use deferred discovery (with fail-closed `authorizeTarget` unpacking) or sandboxed Code Mode; concurrent expensive tools share per-`taskId` quotas reserved synchronously before the first `await`, returning `isError: false` soft rejections on exhaustion (tracked separately in telemetry and never written as `"succeeded"` idempotency receipts).
- [ ] **`[Tests]` Durable memory write gate (OWASP ASI06)**: `untrusted_external` content and tainted sessions are blocked from writing directly to long-term durable memory.
- [ ] **`[Tests]` + `[Ops / Infra]` Temporal validity and provenance**: Stored memories carry source metadata and fail-closed `validUntil` expiry (`[Tests]`); deletions cascade-invalidate derived embeddings, headers, and wiki pages (`[Ops / Infra]`).
- [ ] **`[Conformance: INV-04]` + `[Ops / Infra]` Document-level ACL pre-filtering and IDF isolation**: Hybrid search filters by caller principal *before* BM25 and vector ranking so unauthorized docs cannot crowd out Top-K or distort corpus IDF (`INV-04`); ReBAC live checks paginate/backfill and ultra-sensitive corpora use runtime On-Behalf-Of (OBO) delegated queries (`[Ops / Infra]`).

## 3. Sandbox Isolation and Multi-Agent Coordination (Chapters 6–7)

- [ ] **`[Ops / Infra]` Multi-tenant execution off shared host kernels**: Untrusted code runs inside MicroVMs (Firecracker / E2B) or user-space kernels (gVisor), never plain shared-kernel `runc` containers.
- [ ] **`[Ops / Infra]` Zero-credential sandboxes and execution-domain tripartite isolation**: Long-lived secrets never enter sandbox env vars; trusted egress proxies inject credentials per domain allowlist; high-risk runs separate Agent, Tool/MCP, and Remote Credential Proxy domains, draining in-flight writes before terminal commit and never trusting workspace-written success receipts.
- [ ] **`[Tests]` + `[Ops / Infra]` Hard execution ceilings**: Every command carries hard wall-clock timeouts (process-group `SIGKILL`) and byte-capped outputs (`[Tests]`), plus a network egress allowlist (`[Ops / Infra]`).
- [ ] **`[Tests]` + `[Ops / Infra]` Physical isolation for parallel writers**: Concurrent coding workers operate in isolated `git worktree` checkouts and branches (`[Tests]`), merging only after automated verification and diff review (`[Ops / Infra]`).

## 4. Durable Execution and Least Agency Security (Chapters 8–9)

- [ ] **`[Conformance: INV-09]` + `[Tests]` Cross-session idempotency, reconciliation, and write-once callbacks**: High-risk side effects key globally on `(tenantId, immutableBusinessKey)` (never mutable amounts), persist `pending` intent first, allow safe retry after `isError: true`, run fail-closed `reconcile()` on crash recovery (`INV-09` + `[Tests]`), prevent `A → B → A` rollback drift (`decideRevisionAction`, `[Tests]`), and freeze multi-replica push/pull completion summaries via write-once immutable callbacks (`freezeCallback`, `[Tests]`).
- [ ] **`[Conformance: INV-07]` + `[Tests]` + `[Ops / Infra]` Single-use action-bound approvals**: Every `ApprovalGrant` binds `(sessionId, callId, toolName, fingerprintToolInvocation(toolName, args))` (SHA-256 of canonical JSON `{"args":...,"toolName":...}`; fixed test vector for `"foo"`, `{ a: 1 }` = `9bb9553540a798a9fdc11267e9c693f6bb527c71388a186cfd2d86433511a82e`), enforces `expiresAt` and `expectedStateHash`, consumes atomically at execution (`INV-07` + `[Tests]`), covers all six lifecycle branches (`approved`, `rejected`, `expired`, `withdrawn`, `state_drifted`, `resume_failed`), never overrides `deniedTools` or default tainted-egress blocks, and adds HMAC/asymmetric signatures whenever grants cross trust boundaries (`[Ops / Infra]`).
- [ ] **`[Tests]` Atomic checkpoints and fail-closed recovery**: Checkpoints write via `temp + fsync + rename` or DB transactions; corrupted checkpoints halt fail-closed instead of silently wiping effect ledgers; unknown tools default to deny/approval.
- [ ] **`[Conformance: INV-06]` Break the Lethal Trifecta**: Deterministically block outbound network egress whenever a session combines private data access with untrusted external input (including across compactions).
- [ ] **`[Conformance: INV-08]` MCP tool pinning**: Pin SHA-256 digests of remote tool descriptions, schemas, and side-effect classifications on first trust (TOFU) and block silent rug-pull mutations.
- [ ] **`[Ops / Infra]` Cross-surface policy parity and remote merge locks**: Treat probabilistic safety classifiers as risk-reduction triage, never as a deterministic security boundary for irreversible actions; audit enforcement-scope drift across local sessions, single-repo cloud runs, and multi-session orchestrator threads (where repo `deny` rules/hooks may not load); protect `.github/`, `.claude/`, check scripts, and acceptance tests with `.github/CODEOWNERS` plus required branch protection, and isolate deploy secrets in default-branch-only environments.

## 5. Evaluations, Observability, and Economics (Chapters 10–11)

- [ ] **`[Conformance: INV-10]` + `[Tests]` + `[Ops / Infra]` CI regression evals and Six-Level Evidence Ladder**: Trajectory policy grading maintains `result.messages` vs `events` parity across normal and truncated turns (`INV-10` + `[Tests]`); past incidents live in CI regression suites graded by deterministic final-state assertions (`stateAssertionGrader`, `[Tests]`); delivery gates never mistake local edits or green unit tests for live end-to-end production health (`[Ops / Infra]`).
- [ ] **`[Tests]` + `[Ops / Infra]` Report both `pass@k` and `pass^k`**: Track consecutive-run reliability (`pass^k`) on critical workflows rather than single-hit demos.
- [ ] **`[Ops / Infra]` Anti-cheat eval isolation**: Grading containers exclude answer keys and leaked Git history, and agents cannot edit grader scripts.
- [ ] **`[Tests]` OpenTelemetry GenAI tracing with Privacy by Default**: Emit standard `gen_ai.*` low-cardinality spans with `captureContent: false` by default (opt-in only in scrubbed environments).
- [ ] **`[Conformance: INV-05]` + `[Ops / Infra]` Exact integer cost accounting and budget guards**: Accumulate costs in fixed-point integers (`BigInt` picodollars) and fail-close on missing/contradictory usage telemetry (`INV-05`); reserve worst-case single-turn caps when hard ceilings are required and track cache hit rate split by first-turn write vs subsequent reads (`[Ops / Infra]`).

## 6. Model Gateways, Cloud Sandboxes, and Release Governance (Chapter 12)

- [ ] **`[Tests]` Native protocol passthrough**: Forward native endpoints and version headers (`anthropic-beta`) verbatim—observe without mutating `thinking` signatures, `thoughtSignature`, or `cache_control`.
- [ ] **`[Tests]` Cache-affinity routing and strict ZDR**: Pin sessions via HRW hashing aligned to cache TTL after filtering ZDR/region compliance; avoid blind round-robin across cold pools.
- [ ] **`[Conformance: INV-11]` + `[Tests]` SSE commit boundary, wire-byte 413 caps, and abort propagation**: Handle `PRE_COMMIT` SSE failover and missing-usage classification (`INV-11`), enforce 64 KiB pre-commit buffering and forbid silent retries once `COMMITTED` (`[Tests]`), enforce wire-byte `413` caps locally (zero upstream calls) and never fail over on upstream `413` (`[Tests]`), propagate client disconnects to upstream `AbortSignal` (`[Tests]`), and emit keepalives across proxy idle timeouts (`[Tests]`).
- [ ] **`[Ops / Infra]` Homogeneous warm pools, arrival-rate scaling, and idle node compaction**: Keep credentials outside warm-pool snapshots, scale on queue/claim arrival rates via `EndpointSlice` per-Pod metrics (never `or vector(0)`), run conditional idle-node compaction, verify both pre-checkpoint and post-checkpoint kill recovery, and reap orphan VMs by non-renewable absolute TTLs.
- [ ] **`[Ops / Infra]` Immutable Harness Bundles with session pinning**: Version prompts, tool schemas, compaction thresholds, cache TTLs, and model IDs together; pin in-flight long sessions to their launch bundle.

## 7. Open Protocols, Interaction Engineering, and Progressive Rollout (Chapters 13–16)

- [ ] **`[Conformance: INV-12]` + `[Tests]` + `[Ops / Infra]` MCP `2026-07-28` framing, OAuth, and `elicitation` separation**: Enforce stateless MCP header validation and AG-UI evicted-snapshot guards (`INV-12`), verify zero-mock HTTP MCP framing and `${seq}:${frameIndex}` replay cursors (`[Tests]`), never let business questions (`elicitation`) mint executable `ApprovalGrant` objects (`[Tests]`: `H05`), and enforce RFC 9207 `iss`, RFC 8707 audience binding, and CIMD over deprecated DCR in production auth servers (`[Ops / Infra]`).
- [ ] **`[Ops / Infra]` Declarative UI and remote micro-UI safety**: Prefer allowlisted declarative UI (A2UI) and isolate remote micro-UIs (MCP Apps) in credential-free sandboxed `iframe`s.
- [ ] **`[Ops / Infra]` Browser agent isolation**: Keep autonomous browsers off employee profiles, force traffic through an Egress Proxy allowlist, and hand auth/CAPTCHA/payment submits to humans.
- [ ] **`[Tests]` + `[Ops / Infra]` Interaction objects and anti-deception UI projection (Chapter 14)**: Isolate `question` / `approval` / `secret` (`SecretRef`) / `takeover` requests, forbid `always` grants on irreversible ops, enforce `draining` + monotonic `epoch` + `domRefVersion` with **zero stale-epoch executions**, and enforce server-side L0–L3 visibility, head+tail truncation, visible BiDi escaping (`[U+202E]`), and revision-bound delivery evidence cards (`[Tests]`: `H01`–`H26`); monitor `<2s` rubber-stamp rates in production (`[Ops / Infra]`).
- [ ] **`[Ops / Infra]` Bounded automated PR review loops (Chapters 7, 15)**: Separate PR governance into a fresh-context reviewer, a working coding agent, and pre-merged deterministic CI/`CODEOWNERS` merge rules; enforce a concise `REVIEW.md` with repo-specific severity definitions, `file:line` evidence, CI-overlap skips, **Nit <= 5**, incremental diff-only re-review, and a hard round cap, backed by `CODEOWNERS`-enforced multi-reviewer or cross-family blind review on high-risk paths.
- [ ] **`[Ops / Infra]` Four-stage progressive rollout**: Advance **L0 Shadow → L1 Copilot Drafts → L2 Policy-Bound HITL → L3 Scoped Autonomy** with a per-tool config-level **Kill Switch**.

---

Run the automated reference conformance suite: `cd code-examples && npm ci && npm run test:conformance` · Canonical 150 primary sources: [Appendix B](../../appendix/appendix-b-references.md) · Back to [English Overview](../preface.md)
