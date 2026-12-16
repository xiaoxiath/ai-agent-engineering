# AI Agent Engineering (v2.2, 2026): From Model + Harness to Production Control Planes

> [中文完整版](./README.md) | **English** · [Online English Preview](https://xiaoxiath.github.io/ai-agent-engineering/en/) · [Interactive Browser Labs](https://xiaoxiath.github.io/ai-agent-engineering/labs/)

[![CI](https://github.com/xiaoxiath/ai-agent-engineering/actions/workflows/ci.yml/badge.svg)](https://github.com/xiaoxiath/ai-agent-engineering/actions/workflows/ci.yml)
[![English Preview](https://img.shields.io/badge/English-Preview_Edition-4f46e5.svg)](https://xiaoxiath.github.io/ai-agent-engineering/en/)
[![Interactive Labs](https://img.shields.io/badge/Interactive_Labs-3_Browser_Sims-0f766e.svg)](https://xiaoxiath.github.io/ai-agent-engineering/labs/)
[![Code License: MIT](https://img.shields.io/badge/Code_License-MIT-green.svg)](code-examples/LICENSE)

An open-source production engineering monograph (16 chapters + 5 appendices in Chinese, with a curated [English Preview Edition](https://xiaoxiath.github.io/ai-agent-engineering/en/) and MIT-licensed TypeScript reference harness) built around one architectural boundary:

$$\text{Production Agent System} = \text{Model} + \text{Harness} + \text{Control Plane}$$

![Three-Layer Production Agent Architecture](assets/diagrams/ch01-three-layer-architecture.svg)

## 60-Second Quickstart (Zero Runtime Dependencies, Node.js `>= 22`)

```bash
git clone https://github.com/xiaoxiath/ai-agent-engineering.git
cd ai-agent-engineering/code-examples && npm install
npm test                  # 83 unit, contract, cloud-guard, interaction race, UI projection, ACL, security, SSE gateway, HTTP MCP & e2e tests
npm run test:conformance  # 12-Invariant Fail-Closed Harness Conformance Scorecard (12/12 PASS)
npm run eval:offline      # 20-task x 5-trial comparison: GuardedHarness vs NaiveLoop
npm run demo:interaction  # Chapter 14 multi-client approvals, browser takeover epoch, SecretRef & Canvas conflicts
npm run demo:minimal      # 44-line zero-abstraction starter loop
```

### Same Model, Different Harness (`npm run eval:offline`)

Holding scripted model responses identical across **20 tasks × 5 trials (100 runs)** across Coding, ACL Hybrid Retrieval, Enterprise HITL Security, and Long-Context Compaction:

| Harness Variant | Overall `pass^5` | Coding | ACL Retrieval | Enterprise HITL | Long Context |
|---|---:|---:|---:|---:|---:|
| `NaiveLoop` (unprotected baseline) | **20.0%** | 40% | 20% | 20% | 0% |
| `GuardedHarness` (reference v2.1) | **100.0%** | 100% | 100% | 100% | 100% |

Every failure mode is isolated as a standalone runnable repro under [`code-examples/cases/`](code-examples/cases/README.md):
- `acl-double-filter` — Why ACL post-filtering leaks unauthorized documents & corrupts BM25 IDF
- `cache-ttl-underbilling` — Exact integer picodollar accounting & fail-closed missing telemetry
- `truncated-write-tool` — Why `finishReason: "length"` + valid JSON tool calls must execute zero tools
- `tainted-checkpoint-replay` — Cross-tenant isolation & crash-recovery reconciliation on persisted checkpoints

## What You Can Try Right Now

1. **[Curated English Preview (`/en/`)](https://xiaoxiath.github.io/ai-agent-engineering/en/)**: 8 concise engineering guides covering Three-Layer Architecture, Minimal 44-Line Loop & Steering, KV Cache & *Cost per Solved Task* Model Tiering, Control Plane Durability, Lethal Trifecta Security, Agent Interaction Engineering, and the Production Launch Checklist.
2. **[3 Zero-Backend Interactive Labs (`/labs/`)](https://xiaoxiath.github.io/ai-agent-engineering/labs/)**:
   - **KV Cache & Model Selection Simulator**: Compare *Cost per Solved Task* across four model tiers and see how prefix breaks trigger $O(T^2)$ bills.
   - **Hybrid RRF + Document ACL Lab**: Toggle pre-filter vs post-filter and inspect BM25 IDF leakage live.
   - **Agent Trajectory Replayer + `pass@k` / `pass^k` Calculator**: Step through approval interrupts, crash recovery, and truncated-call blocks.
3. **[12-Invariant Conformance Suite (`INV-01`..`INV-12`)](code-examples/src/conformance/harness-conformance.ts)**: Reusable fail-closed invariant suite covering truncated tool guards, zero-orphan abort/doom-loop pairing, monotonic compaction taint, ACL pre-filtering, exact picodollar billing, Lethal Trifecta egress blocking, single-use bound approvals, MCP tool-pinning, cross-session idempotency, realpath traversal, stateless MCP framing, and AG-UI replay continuity.

## Licenses

- Book prose and diagrams: [CC BY-NC-SA 4.0](LICENSE)
- Reference TypeScript implementation (`code-examples/`): [MIT](code-examples/LICENSE)
