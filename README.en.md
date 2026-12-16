# AI Agent Engineering

> [中文完整版](./README.md) | **English** · [Interactive Browser Labs (EN)](https://xiaoxiath.github.io/ai-agent-engineering/en/labs/) · [English Guides](https://xiaoxiath.github.io/ai-agent-engineering/en/) · [TypeScript Source](code-examples/)

[![CI](https://github.com/xiaoxiath/ai-agent-engineering/actions/workflows/ci.yml/badge.svg)](https://github.com/xiaoxiath/ai-agent-engineering/actions/workflows/ci.yml)
[![Interactive Labs](https://img.shields.io/badge/Interactive_Labs-EN_Browser_Sims-0f766e.svg)](https://xiaoxiath.github.io/ai-agent-engineering/en/labs/)
[![English Preview](https://img.shields.io/badge/English-Guides_&_Checklist-4f46e5.svg)](https://xiaoxiath.github.io/ai-agent-engineering/en/)
[![Code License: MIT](https://img.shields.io/badge/Code_License-MIT-green.svg)](code-examples/LICENSE)
[![Book License: CC BY-NC-SA 4.0](https://img.shields.io/badge/Book_License-CC%20BY--NC--SA%204.0-lightgrey.svg)](LICENSE)

A zero-dependency TypeScript reference harness and open-source production engineering monograph for testing tool execution, document permissions, human approvals, cloud guards, and crash recovery.

**`GuardedHarness 100%` vs. `NaiveLoop 20%`** on the included deterministic offline regression suite · **83 passing tests** · **12-invariant fail-closed conformance suite** · **Zero third-party runtime dependencies**

## Verify in ~30 Seconds (Node.js `>= 22`, No API Key Required)

```bash
git clone https://github.com/xiaoxiath/ai-agent-engineering.git
cd ai-agent-engineering/code-examples
npm ci
npm run eval:offline      # GuardedHarness 100/100 vs NaiveLoop 20/100
npm run test:conformance  # 12/12 Fail-Closed Harness Conformance Scorecard
npm test                  # 83 tests: cloud guards, interaction races, UI projection, HTTP MCP, gateway & e2e
```

### Offline Harness Comparison (`npm run eval:offline`)

20 hand-written regression cases repeated 5 times per harness (100 runs each) across Coding, ACL Hybrid Retrieval, Enterprise HITL Approvals, and Long-Context Compaction:

| Harness Variant | Overall `pass^5` | Coding | ACL Retrieval | Enterprise HITL | Long Context |
|---|---:|---:|---:|---:|---:|
| `NaiveLoop` (minimal baseline) | **20.0%** | 40% | 20% | 20% | 0% |
| `GuardedHarness` (reference implementation) | **100.0%** | 100% | 100% | 100% | 100% |

> **Scope note:** Both harnesses receive identical inputs per task, but the baseline deliberately omits selected controls, several cases repeat the same failure pattern, and compaction cases do not invoke a model. These numbers characterize the included deterministic fixtures—not live-model accuracy or production failure rates.

## Five Concrete Engineering Checks You Can Inspect Right Now

1. **Truncated write & orphan-ID guards (`INV-01`, `INV-02`)**: Syntactically valid `edit_file` tool calls returned under `finishReason: "length"` execute **zero** tools and still append a paired error tool result ([`harness-conformance.ts`](code-examples/src/conformance/harness-conformance.ts)).
2. **ACL pre-filter BM25 IDF isolation (`INV-04`)**: Compares an authorized document's BM25 score with and without restricted documents present in the corpus ([`hybrid-search.ts`](code-examples/src/memory/hybrid-search.ts)) — or toggle pre-filter vs post-filter live in the [English Browser Lab (`/en/labs/#acl`)](https://xiaoxiath.github.io/ai-agent-engineering/en/labs/#acl).
3. **20 concurrent callers racing for 1 quota slot (`TaskQuotaGuard`)**: Synchronous reservation before the first `await` yields 1 provider call and 19 non-retryable soft rejections on a shared in-process guard, keeping uncertain outcomes reserved pending reconciliation ([`task-quota-guard.ts`](code-examples/src/tools/task-quota-guard.ts), [`cloud-production-guards.test.ts`](code-examples/tests/cloud-production-guards.test.ts)).
4. **Byte-exact HTTP gateway boundary (`BoundedRequestBody`)**: Local HTTP server tests verify 256-byte acceptance vs 257-byte local `413` (zero upstream calls), chunked upload termination, and zero backup failover on upstream `413` ([`bounded-request-body.ts`](code-examples/src/gateway/bounded-request-body.ts)).
5. **Write-once immutable callbacks (`ImmutableCallbackFreeze`)**: Defensive input snapshotting before `await` plus a strict RFC 8259 JSON profile (fatal UTF-8, duplicate-key rejection, safe integer bounds) ensures concurrent writers converge on one persisted object and identical SHA-256 digests ([`immutable-callback.ts`](code-examples/src/runtime/immutable-callback.ts)).

Every core failure mode also has a standalone runnable repro under [`code-examples/cases/`](code-examples/cases/README.md):
- `acl-double-filter` — ACL post-filtering top-5 starvation & BM25 corpus distortion
- `cache-ttl-underbilling` — Integer picodollar accounting & fail-closed missing telemetry
- `truncated-write-tool` — `finishReason: "length"` + valid JSON tool call executing zero tools
- `tainted-checkpoint-replay` — Cross-tenant isolation & crash-recovery reconciliation on persisted checkpoints

## Architecture & Full Monograph

$$\text{Production Agent System} = \text{Model} + \text{Harness} + \text{Control Plane}$$

![Three-Layer Production Agent Architecture](assets/diagrams/ch01-three-layer-architecture.svg)

The full monograph is written in Chinese (**16 chapters + 5 appendices, ~170k characters, 46 vector SVG diagrams, 148 primary-source references, CI-checked verbatim excerpts**). International readers can use three English entry points:

1. **[Interactive Browser Labs (`/en/labs/`)](https://xiaoxiath.github.io/ai-agent-engineering/en/labs/)**:
   - **Cache Costs & Model Selection**: Simulate cumulative session bills and compare *Cost per Solved Task* across three illustrative model profiles.
   - **Hybrid Search & Document Permissions**: Toggle pre-filter vs post-filter and inspect top-5 starvation and BM25 corpus size `N`.
   - **Trace Replay & Reliability**: Step through illustrative execution traces and compare `pass@k` vs `pass^k`.
2. **[English Preview Edition (`/en/`)](https://xiaoxiath.github.io/ai-agent-engineering/en/)**: An overview, six chapter guides (Ch. 1, 2, 3 & 11, 8, 9, 14), and the Appendix C production launch checklist.
3. **[Reference Conformance Scorecard (`INV-01`..`INV-12`)](code-examples/src/conformance/harness-conformance.ts)**: Run `npm run test:conformance` to inspect all 12 fail-closed checks spanning tool execution, prefix stability, ACL retrieval, integer budget ledgers, Lethal Trifecta egress, single-use approvals, MCP pinning, event/idempotency durability, trajectory grading, SSE gateway failover, and MCP `2026-07-28` / AG-UI framing.

## More Demos & Scope Boundaries

```bash
cd code-examples
npm run demo:minimal      # 44-line zero-abstraction starter loop
npm run demo:interaction  # Ch. 14 multi-client approvals, browser takeover epoch, SecretRef & Canvas conflicts
npm run demo:coding       # Ch. 15 coding loop + independent verification + pass^3=1
npm run demo:enterprise   # Ch. 16 durable HITL refund + cross-instance idempotent replay
npm run demo:mcp-lab      # Zero-mock loopback HTTP MCP server restart + staging approval
```

The default 83 tests, 12 conformance checks, and 20-task benchmark use deterministic providers against real local filesystems, HTTP servers, Git worktrees, and OS subprocesses (run `OPENAI_API_KEY="sk-..." npm run demo:live` to hit a live OpenAI-compatible API). The built-in `LocalRestrictedSandbox` is intended for trusted repositories, not untrusted multi-tenant isolation.

## Licenses

- Reference TypeScript implementation (`code-examples/`): [MIT](code-examples/LICENSE)
- Book prose and diagrams: [CC BY-NC-SA 4.0](LICENSE)
