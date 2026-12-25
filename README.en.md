# AI Agent Engineering

> [中文完整版](./README.md) | **English (v2.3.1, 2026)** · [Read Online (16 Chapters)](https://xiaoxiath.github.io/ai-agent-engineering/en/) · [Interactive Browser Labs (EN)](https://xiaoxiath.github.io/ai-agent-engineering/en/labs/) · [Free Vector PDF (`v2.3.1`)](https://github.com/xiaoxiath/ai-agent-engineering/releases/tag/v2.3.1) · [TypeScript Source](code-examples/)

[![CI](https://github.com/xiaoxiath/ai-agent-engineering/actions/workflows/ci.yml/badge.svg)](https://github.com/xiaoxiath/ai-agent-engineering/actions/workflows/ci.yml)
[![English Edition](https://img.shields.io/badge/English_Edition-Full_16_Chapters-4f46e5.svg)](https://xiaoxiath.github.io/ai-agent-engineering/en/)
[![Interactive Labs](https://img.shields.io/badge/Interactive_Labs-EN_Browser_Sims-0f766e.svg)](https://xiaoxiath.github.io/ai-agent-engineering/en/labs/)
[![Release](https://img.shields.io/github/v/release/xiaoxiath/ai-agent-engineering?label=ZH_%26_EN_PDF)](https://github.com/xiaoxiath/ai-agent-engineering/releases/tag/v2.3.1)
[![Code License: MIT](https://img.shields.io/badge/Code_License-MIT-green.svg)](code-examples/LICENSE)
[![Book License: CC BY-NC-SA 4.0](https://img.shields.io/badge/Book_License-CC%20BY--NC--SA%204.0-lightgrey.svg)](LICENSE)

An open-source production systems monograph and zero-dependency TypeScript reference harness for software engineers and architects. It decomposes agent prototypes into three verifiable, observable, and crash-recoverable engineering boundaries:

$$\text{Production Agent System} = \text{Model} + \text{Harness} + \text{Control Plane}$$

| Read Online | Interactive Browser Labs | Offline PDF & Complete Chinese Edition |
|---|---|---|
| **[English Online Reader (`/en/`)](https://xiaoxiath.github.io/ai-agent-engineering/en/)**<br>All 16 Chapters + 2 Appendices · `Cmd+K` Full-Text Search · 12 English Vector SVGs | **[English Labs (`/en/labs/`)](https://xiaoxiath.github.io/ai-agent-engineering/en/labs/)**<br>KV Cache Economics · ACL Pre vs Post Filter · Trace Replay (`pass@k` / `pass^k`) | **[Free Pure-Vector PDF (`v2.3.1`)](https://github.com/xiaoxiath/ai-agent-engineering/releases/tag/v2.3.1)**<br>**[中文完整版 (`/`, 170k chars)](https://xiaoxiath.github.io/ai-agent-engineering/)** |

![Three-Layer Production Agent Architecture](assets/diagrams-en/en-ch01-three-layer-architecture.svg)

## Highlights

- **Full 16-Chapter English Concise Edition (`~39k words`)**: Covers all **6 Parts, 16 Chapters, and 2 Appendices** with **12 bespoke pure-English vector SVGs** (`assets/diagrams-en/`), subsection-level search, and a free pure-vector English PDF (`ai-agent-engineering-v2-en.pdf`, 0 embedded bitmaps). The complete Chinese monograph (**~170k characters, 46 vector SVGs**) is maintained in parallel.
- **Every Claim Verified in CI**: 30 code excerpts are byte-matched against `code-examples/` with live line anchors; **150 canonical primary-source references** (papers, specs, and source repos) are cross-checked 1:1 in [Appendix B](appendix/appendix-b-references.md); empirical data, engineering heuristics, and architectural inferences are explicitly separated.
- **Zero-Dependency TypeScript Reference Harness**: [code-examples/](code-examples/README.md) ships **25,000+ lines** of strict TypeScript (only `typescript` and `@types/node` as devDependencies), **85 automated tests** (covering cloud production guards and `H01`–`H26` interaction invariants), a **12-invariant fail-closed conformance suite** (`INV-01`..`INV-12`), **4 standalone failure repros**, and **5 offline end-to-end demos**.

---

## English Edition Table of Contents

Start with the [Preface](en/preface.md), or jump directly to any part:

| Part | Chapters (Markdown in Repo) | Core Production Engineering Focus |
|---|---|---|
| **Part 1: Foundations & Harness** | [Ch. 1](en/chapters/ch01-model-plus-harness.md) · [Ch. 2](en/chapters/ch02-minimal-agent-loop.md) | Workflow vs Agent decision rule; 44-line starter loop to production loop with truncated-write guard, doom-loop breaker, dual-queue steering, and bounded stop hooks |
| **Part 2: Context, Tools, Memory & Sandboxes** | [Ch. 3](en/chapters/ch03-context-and-kv-cache.md) · [Ch. 4](en/chapters/ch04-tools-aci-and-skills.md) · [Ch. 5](en/chapters/ch05-memory-and-filesystem.md) · [Ch. 6](en/chapters/ch06-sandbox-and-isolation.md) | KV cache prefix stability & 2-stage compaction; ACI contracts, `TaskQuotaGuard`, Code Mode & `SKILL.md`; file-first memory & ACL pre-filter RRF; tripartite execution isolation & MicroVMs |
| **Part 3: Orchestration & Durability** | [Ch. 7](en/chapters/ch07-multi-agent-and-worktrees.md) · [Ch. 8](en/chapters/ch08-control-plane-and-durability.md) | Read-only subagents + Git worktrees; event sourcing, fencing leases, cross-session idempotency ledgers & write-once immutable callbacks |
| **Part 4: Security & Least Agency** | [Ch. 9](en/chapters/ch09-security-and-least-agency.md) | OWASP Agentic Top 10 (2026), empirical approval fatigue, Lethal Trifecta taint blocking, cross-surface enforcement parity, single-use bound `ApprovalGrant`, and MCP SHA-256 tool pinning |
| **Part 5: Evals, Economics & Platforms** | [Ch. 10](en/chapters/ch10-evals-and-benchmarks.md) · [Ch. 11](en/chapters/ch11-observability-and-economics.md) · [Ch. 12](en/chapters/ch12-production-platform.md) | Outcome graders, `pass@k` vs `pass^k`, 20-task benchmark; OTel GenAI, picodollar ledgers & 4-tier model routing; pass-through SSE gateway, byte-exact `413` & cloud WarmPools |
| **Part 6: Protocols, Interaction & Cases** | [Ch. 13](en/chapters/ch13-open-protocol-stack.md) · [Ch. 14](en/chapters/ch14-agent-interaction-engineering.md) · [Ch. 15](en/chapters/ch15-case-coding-agent.md) · [Ch. 16](en/chapters/ch16-case-browser-and-enterprise.md) | MCP `2026-07-28`, A2A, ACP, AG-UI & A2UI; Presence × Consequence interaction engineering, IOM & anti-spoofing UI projections; Coding, Browser & Enterprise case studies |
| **Appendices** | [Appendix A](en/appendix/appendix-a-reference-harness.md) · [Appendix C](en/appendix/appendix-c-production-checklist.md) · [Appendix B (150 Sources)](appendix/appendix-b-references.md) | Chapter-to-source-to-test map, Production Launch Security and Reliability Checklist, and canonical 150-source bibliography |

---

## Reference Harness & Local Verification (Node.js `>= 22`, No API Key Required)

```bash
git clone https://github.com/xiaoxiath/ai-agent-engineering.git
cd ai-agent-engineering/code-examples && npm ci

npm run typecheck         # Strict TypeScript check
npm test                  # 85 tests: cloud guards, interaction races, UI projection, HTTP MCP, gateway & e2e
npm run test:conformance  # 12/12 Fail-Closed Harness Conformance Scorecard (INV-01..INV-12)
npm run eval:offline      # 20-task deterministic regression comparison (NaiveLoop 20.0% vs GuardedHarness 100.0%)

# Offline end-to-end demos
npm run demo:minimal      # 44-line zero-abstraction starter loop
npm run demo:interaction  # Ch. 14 multi-client approvals, browser takeover epoch, SecretRef & Canvas conflicts
npm run demo:coding       # Ch. 15 coding loop + independent verification + pass^3=1
npm run demo:enterprise   # Ch. 16 durable HITL refund + cross-instance idempotent replay
npm run demo:mcp-lab      # Zero-mock loopback HTTP MCP server restart + staging approval
```

### Five Concrete Checks & Standalone Failure Repros

1. **Truncated write & orphan-ID guards (`INV-01`, `INV-02`)**: Syntactically valid `delete_file` tool calls returned under `finishReason: "length"` execute **zero** tools and still append a paired error tool result ([`harness-conformance.ts`](code-examples/src/conformance/harness-conformance.ts)).
2. **ACL pre-filter BM25 IDF isolation (`INV-04`)**: Compares an authorized document's BM25 score with and without restricted documents present in the corpus ([`hybrid-search.ts`](code-examples/src/memory/hybrid-search.ts)) — or toggle pre-filter vs post-filter live in the [English Browser Lab (`/en/labs/#acl`)](https://xiaoxiath.github.io/ai-agent-engineering/en/labs/#acl).
3. **20 concurrent callers racing for 1 quota slot (`TaskQuotaGuard`)**: Synchronous reservation before the first `await` yields 1 provider call and 19 non-retryable soft rejections on a shared in-process guard, keeping uncertain outcomes reserved pending reconciliation ([`task-quota-guard.ts`](code-examples/src/tools/task-quota-guard.ts), [`cloud-production-guards.test.ts`](code-examples/tests/cloud-production-guards.test.ts)).
4. **Byte-exact HTTP gateway boundary (`readBoundedRequestBody`)**: Local HTTP server tests verify 256-byte acceptance vs 257-byte local `413` (zero upstream calls), chunked upload termination, and zero backup failover on upstream `413` ([`bounded-request-body.ts`](code-examples/src/gateway/bounded-request-body.ts)).
5. **Write-once immutable callbacks (`freezeCallback`)**: Defensive input snapshotting before `await` plus a strict RFC 8259 JSON profile (fatal UTF-8, duplicate-key rejection, safe integer bounds) ensures concurrent writers converge on one persisted object and identical SHA-256 digests ([`immutable-callback.ts`](code-examples/src/runtime/immutable-callback.ts)).

Four core failure modes also ship as standalone runnable repros under [`code-examples/cases/`](code-examples/cases/README.md): `acl-double-filter`, `cache-ttl-underbilling`, `truncated-write-tool`, and `tainted-checkpoint-replay`. Across the 20 deterministic regression fixtures in `npm run eval:offline` (characterizing harness boundary enforcement on identical per-task inputs rather than live-model intelligence):

| Harness Variant | Overall `pass^5` | Coding | ACL Retrieval | Enterprise HITL | Long Context |
|---|---:|---:|---:|---:|---:|
| `NaiveLoop` (minimal baseline) | **20.0%** | 40% | 20% | 20% | 0% |
| `GuardedHarness` (reference implementation) | **100.0%** | 100% | 100% | 100% | 100% |

The default 85 tests, 12 conformance checks, and 20-task benchmark use deterministic providers against real local filesystems, HTTP servers, Git worktrees, and OS subprocesses (run `OPENAI_API_KEY="sk-..." npm run demo:live` or `npm run eval:live` to hit a live OpenAI-compatible API). The built-in `LocalRestrictedSandbox` is intended for trusted repositories, not untrusted multi-tenant isolation.

## Licenses

- Reference TypeScript implementation (`code-examples/`): [MIT](code-examples/LICENSE)
- Book prose and diagrams: [CC BY-NC-SA 4.0](LICENSE)
