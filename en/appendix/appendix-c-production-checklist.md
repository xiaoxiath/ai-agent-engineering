# Appendix C: Production Launch Security and Reliability Checklist

Use this checklist as a PR review and release gate before launching a new production agent or major capability upgrade. Every item maps directly to failure modes analyzed across Chapters 1–16 and verified in [`code-examples/`](../../code-examples/README.md).

---

## 1. Harness Kernel and Context Stability (Chapters 1–3)

- [ ] **Agent justified over deterministic workflow**: The task cannot be solved more reliably with plain code or a fixed multi-step workflow.
- [ ] **Hard loop ceilings and abnormal finish guards (`INV-01`, `INV-02`)**: Loop enforces `maxSteps`, doom-loop detection, `AbortSignal` pairing, and executes **zero** tools whenever `finishReason` is `length`, `content_filter`, or `error`—appending paired error tool results for every skipped `tool_call_id`.
- [ ] **Mid-run steering and Plan Mode isolation**: `steer` never injects mid-batch to break `tool_call ↔ tool_result` pairing; Plan Mode is enforced by `preToolUse` hooks and read-only sandboxes without rewriting static tool prefixes; `onTurnEnd` stop hooks have explicit retry caps.
- [ ] **KV Cache prefix discipline (`INV-03`)**: System prompts, `AGENTS.md`, and code-point sorted tool schemas contain zero per-turn timestamps or random UUIDs; dynamic facts append strictly at the tail.
- [ ] **Compaction budget with taint retention**: Long sessions apply bounded tool-output truncation/offloading and threshold-triggered structured compaction that preserves tool pairing, offloaded file pointers, and monotonic taint metadata.

## 2. Tools, Skills, and Memory Hygiene (Chapters 4–5)

- [ ] **Poka-Yoke tool contracts**: Every tool validates required keys, rejects unknown keys and non-finite numbers, and returns actionable recovery guidance instead of raw stack traces.
- [ ] **Tool scale & zero-`await` shared quotas**: Large catalogs use deferred discovery (with fail-closed `authorizeTarget` unpacking) or sandboxed Code Mode; concurrent expensive tools share per-`taskId` quotas reserved synchronously before the first `await`, returning `isError: false` soft rejections on exhaustion (tracked separately in telemetry and never written as `"succeeded"` idempotency receipts).
- [ ] **Durable memory write gate (OWASP ASI06)**: `untrusted_external` content and tainted sessions are blocked from writing directly to long-term durable memory.
- [ ] **Temporal validity and provenance**: Stored memories carry source metadata and fail-closed `validUntil` expiry; deletions cascade-invalidate derived embeddings, headers, and wiki pages.
- [ ] **Document-level ACL pre-filtering and IDF isolation (`INV-04`)**: Hybrid search filters by caller principal *before* BM25 and vector ranking so unauthorized docs cannot crowd out Top-K or distort corpus IDF; ReBAC live checks paginate/backfill; ultra-sensitive corpora use runtime On-Behalf-Of (OBO) delegated queries instead of wide-access copies.

## 3. Sandbox Isolation and Multi-Agent Coordination (Chapters 6–7)

- [ ] **Multi-tenant execution off shared host kernels**: Untrusted code runs inside MicroVMs (Firecracker / E2B) or user-space kernels (gVisor), never plain shared-kernel `runc` containers.
- [ ] **Zero-credential sandboxes and execution-domain tripartite isolation**: Long-lived secrets never enter sandbox env vars; trusted egress proxies inject credentials per domain allowlist; high-risk runs separate Agent, Tool/MCP, and Remote Credential Proxy domains, draining in-flight writes before terminal commit and never trusting workspace-written success receipts.
- [ ] **Hard execution ceilings**: Every command carries hard wall-clock timeouts (process-group `SIGKILL`), byte-capped outputs, and an egress allowlist.
- [ ] **Physical isolation for parallel writers**: Concurrent coding workers operate in isolated `git worktree` checkouts and branches, merging only after automated verification and diff review.

## 4. Durable Execution and Least Agency Security (Chapters 8–9)

- [ ] **Cross-session idempotency, reconciliation, and write-once callbacks (`INV-09`)**: High-risk side effects key globally on `(tenantId, immutableBusinessKey)` (never mutable amounts), persist `pending` intent first, allow safe retry after `isError: true`, run fail-closed `reconcile()` on crash recovery, prevent `A → B → A` rollback drift (`decideRevisionAction`), and freeze multi-replica push/pull completion summaries via write-once immutable callbacks (`freezeCallback`).
- [ ] **Single-use action-bound approvals (`INV-07`)**: Every `ApprovalGrant` binds `(sessionId, callId, toolName, sha256(canonicalArgs))`, enforces `expiresAt` and `expectedStateHash`, consumes atomically at execution (with HMAC/asymmetric signatures across trust boundaries), covers all six lifecycle branches (`approved`, `rejected`, `expired`, `withdrawn`, `state_drifted`, `resume_failed`), and never overrides `deniedTools` or default tainted-egress blocks.
- [ ] **Atomic checkpoints and fail-closed recovery**: Checkpoints write via `temp + fsync + rename` or DB transactions; corrupted checkpoints halt fail-closed instead of silently wiping effect ledgers; unknown tools default to deny/approval.
- [ ] **Break the Lethal Trifecta (`INV-06`)**: Deterministically block outbound network egress whenever a session combines private data access with untrusted external input (including across compactions).
- [ ] **MCP tool pinning (`INV-08`)**: Pin SHA-256 digests of remote tool descriptions, schemas, and side-effect classifications on first trust (TOFU) and block silent rug-pull mutations.

## 5. Evaluations, Observability, and Economics (Chapters 10–11)

- [ ] **CI regression evals and Six-Level Evidence Ladder**: Past incidents live in CI regression suites graded by deterministic final-state assertions (`INV-10`); delivery gates never mistake local edits or green unit tests for live end-to-end production health.
- [ ] **Report both `pass@k` and `pass^k`**: Track consecutive-run reliability (`pass^k`) on critical workflows rather than single-hit demos.
- [ ] **Anti-cheat eval isolation**: Grading containers exclude answer keys and leaked Git history, and agents cannot edit grader scripts.
- [ ] **OpenTelemetry GenAI tracing with Privacy by Default**: Emit standard `gen_ai.*` low-cardinality spans with `captureContent: false` by default (opt-in only in scrubbed environments).
- [ ] **Exact integer cost accounting and budget guards (`INV-05`)**: Accumulate costs in fixed-point integers (`BigInt` picodollars), fail-close on missing/contradictory usage telemetry, reserve worst-case single-turn caps when hard ceilings are required, and track cache hit rate split by first-turn write vs subsequent reads.

## 6. Model Gateways, Cloud Sandboxes, and Release Governance (Chapter 12)

- [ ] **Native protocol passthrough**: Forward native endpoints and version headers (`anthropic-beta`) verbatim—observe without mutating `thinking` signatures, `thoughtSignature`, or `cache_control`.
- [ ] **Cache-affinity routing and strict ZDR**: Pin sessions via HRW hashing aligned to cache TTL after filtering ZDR/region compliance; avoid blind round-robin across cold pools.
- [ ] **SSE commit boundary (`INV-11`), wire-byte 413 caps, and abort propagation**: Fail over only during `PRE_COMMIT` (64 KiB bounded buffer); forbid silent retries once `COMMITTED`; enforce wire-byte `413` caps locally (zero upstream calls) and never fail over on upstream `413`; propagate client disconnects to upstream `AbortSignal` and emit keepalives across proxy idle timeouts.
- [ ] **Homogeneous warm pools, arrival-rate scaling, and idle node compaction**: Keep credentials outside warm-pool snapshots, scale on queue/claim arrival rates via `EndpointSlice` per-Pod metrics (never `or vector(0)`), run conditional idle-node compaction, verify both pre-checkpoint and post-checkpoint kill recovery, and reap orphan VMs by non-renewable absolute TTLs.
- [ ] **Immutable Harness Bundles with session pinning**: Version prompts, tool schemas, compaction thresholds, cache TTLs, and model IDs together; pin in-flight long sessions to their launch bundle.

## 7. Open Protocols, Interaction Engineering, and Progressive Rollout (Chapters 13–16)

- [ ] **MCP `2026-07-28` OAuth and `elicitation` separation (`INV-12`)**: Validate stateless MCP headers, RFC 9207 `iss`, RFC 8707 audience binding, and prefer CIMD over deprecated DCR; never let business questions (`elicitation`) mint executable `ApprovalGrant` objects.
- [ ] **AG-UI replay cursors and declarative UI safety**: Resume SSE with `${seq}:${frameIndex}` cursors, enforce evicted-snapshot resync, prefer allowlisted declarative UI (A2UI), and isolate remote micro-UIs (MCP Apps) in credential-free sandboxed `iframe`s.
- [ ] **Browser agent isolation**: Keep autonomous browsers off employee profiles, force traffic through an Egress Proxy allowlist, and hand auth/CAPTCHA/payment submits to humans.
- [ ] **Interaction objects and anti-deception UI projection (Chapter 14)**: Isolate `question` / `approval` / `secret` (`SecretRef`) / `takeover` requests; forbid `always` grants on irreversible ops; enforce `draining` + monotonic `epoch` + `domRefVersion` with **zero stale-epoch executions**; enforce server-side L0–L3 visibility, head+tail truncation, visible BiDi escaping (`[U+202E]`), and revision-bound delivery evidence cards; monitor `<2s` rubber-stamp rates.
- [ ] **Four-stage progressive rollout**: Advance **L0 Shadow → L1 Copilot Drafts → L2 Policy-Bound HITL → L3 Scoped Autonomy** with a per-tool config-level **Kill Switch**.

---

Run the automated reference conformance suite: `cd code-examples && npm ci && npm run test:conformance` · Canonical 148 primary sources: [Appendix B](../../appendix/appendix-b-references.md) · Back to [English Overview](../preface.md)
