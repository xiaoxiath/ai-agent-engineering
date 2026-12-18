# Chapter 16: Case Studies — Browser Co-Driving, Enterprise HITL, and Rollout

Teams that succeed with a local coding agent often port the exact same harness straight into browser procurement or customer-refund workflows—and hit two walls during week one. A browser agent visiting a vendor page follows an indirect prompt injection hidden in a product review and pastes internal notes into a third-party form. Meanwhile, a refund agent hits a payment-gateway timeout, retries without approval isolation or idempotency, and refunds the same `$180` order twice. *(Illustrative scenario.)*

Outside an IDE, there is no `tsc` or `git revert` to reverse a wire transfer or pull back leaked private data. This chapter covers two complementary production domains and the four-stage rollout playbook that governs both:
- **Section 16.1 (Browser & Computer-Use Agents)**: Architectural and security defense blueprint (the shared-browser `epoch` / `draining` takeover state machine is implemented and verified in [Chapter 14](./ch14-agent-interaction-engineering.md); no external browser driver is bundled here).
- **Sections 16.2–16.4**: Complete runnable end-to-end assembly of the enterprise HITL refund agent ([`enterprise-agent-demo.ts`](../../code-examples/src/examples/enterprise-agent-demo.ts)), zero-mock HTTP MCP restart boundary ([`local-hygiene-mcp-demo.ts`](../../code-examples/src/examples/local-hygiene-mcp-demo.ts)), and progressive autonomy rollout.

---

## 16.1 Browser and Computer-Use Agent Architecture

Operating live GUIs introduces two hazards rare in codebases: **high observation noise** (raw HTML spans tens of kilobytes; screenshots carry irrelevant chrome) and **asynchronous state drift** (popups, list reflows, and focus steals).

### Comparing Perception and Action Grounding Paths

| Dimension | Structured Accessibility Tree (Playwright MCP / `agent-browser` / `playwright-cli`) | Raw Pixel Screenshots + `(x, y)` Coordinates | Hybrid Grounding (AXTree + OmniParser / SoM) |
| :--- | :--- | :--- | :--- |
| **Observation** | Semantic roles (`button`, `textbox`), names, stable ref IDs | Full or cropped screen bitmaps | Default AXTree; targeted screenshot + visual marks where DOM is opaque |
| **Stability** | Immune to viewport scaling and layout shifts | Sensitive to DPI, scroll offset, dense forms | High on standard web; falls back cleanly on heterogeneous UIs |
| **Token & latency cost** | Compact text; low latency (CLI + disk snapshots avoid MCP schema tax) | Heavy multimodal token cost per turn | Pays visual cost only when needed |
| **Failure boundary** | Canvas, WebGL, custom unlabeled widgets, native desktop apps | Coordinate mis-clicks, visual spoofing, context bloat | More complex dual-state alignment |

Regardless of perception path, guard against **Snapshot Staleness**: an async SPA reflow can turn a "Cancel" button ID into "Confirm Payment" between planning and clicking. Re-snapshot and verify target semantics before high-risk actions, enforce `SharedResourceControl` (`draining`, monotonic `epoch`, `domRefVersion`, [Chapter 14](./ch14-agent-interaction-engineering.md)), and hand checkout/payment confirmations to a human. For Canvas/WebGL apps lacking DOM semantics, expose an internal test-mode state tree (`ui_tree` / `app_state`) plus console/network logs alongside keyframe screenshots.

**Capability benchmarks & boundaries:** *OSWorld* (Xie et al., 2024) grades cross-app desktop tasks via deterministic OS final-state scripts, revealing long-horizon state-sync brittleness; *BrowseComp* (Wei et al., 2025) evaluates hard-to-find web fact retrieval. **Hard selection rule:** whenever a target system exposes an authenticated REST, GraphQL, or MCP API, call the API—reserve Computer-Use strictly for legacy API-less apps or open-web research.

### Browser Security Red Lines: Defeating the Lethal Trifecta

Browser agents sit directly inside Simon Willison's **Lethal Trifecta**: private data + untrusted web content + outbound communication. *AgentDojo* (2024) showed system-prompt warnings fail against adaptive indirect prompt injection, while *CaMeL* (Google / DeepMind / ETH Zürich, 2025) demonstrated that separating control flow from untrusted data with deterministic capability policies achieves **77%** provably secure task completion (versus **84%** undefended).

Never run an autonomous browser agent inside an employee's primary logged-in browser profile. Enforce four structural boundaries:

1. **Ephemeral isolated browser sandboxes**: Launch a clean container or Firecracker MicroVM browser per task with zero ambient cookies or strictly scoped tokens; destroy on exit.
2. **Network-layer Egress Proxy allowlist**: Force all browser egress through a controlled proxy blocking cloud metadata endpoints (`169.254.169.254`), private RFC 1918 subnets, and unauthorized external domains. **Do not rely solely on tool-layer taint hooks:** tool hooks block explicit agent tools, but cannot stop a malicious web page from exfiltrating data via `<img>`, CSS, `fetch`, form redirects, or DNS prefetch inside the browser engine.
3. **Human handoff for auth, CAPTCHAs, and irreversible submits**: Pause and hand control to a visible user UI for logins, 2FA, anti-bot challenges, order placement, and payments. Never put plaintext credentials into model context.
4. **Monotonic control-plane taint blocking**: Tag scraped web content `untrusted_external` and preserve taint metadata across context compaction inside [`policy-engine.ts`](../../code-examples/src/security/policy-engine.ts).

---

## 16.2 Enterprise Transaction Agents: Why `pass^k` Governs Compliance

In enterprise workflows (refunds, ticket rebooking, claims, supply-chain orders), the primary failure modes are **policy drift** and **duplicate irreversible side effects**.

*τ-bench* (Yao et al., 2024) grades multi-turn retail and airline interactions by comparing the **final simulated database state** against ground truth and introduced **`pass^k`**—the probability that all $k$ independent runs stay 100% policy-compliant. In Q&A chat, `pass@k` ("at least one right answer") can look impressive; in finance, nine compliant refunds and one unauthorized `$2,000` payout is an incident. *τ²-Bench* (Barres et al., 2025) extends this to **dual-control environments** where both agent and human mutate shared state.

The architectural rule is unambiguous: **keep compliance checks and idempotency in deterministic host code, never in prompt pleas.** Let the model interpret intent and draft tool calls; let deterministic policy hooks and ledgers decide whether a `$180` refund requires human approval and guarantee it executes at most once.

---

## 16.3 End-to-End Assembly: `enterprise-agent-demo.ts` and Zero-Mock HTTP Restart

[`enterprise-agent-demo.ts`](../../code-examples/src/examples/enterprise-agent-demo.ts) wires five production pillars from earlier chapters into one runnable offline closed loop (`npm run demo:enterprise`):

| Production Pillar | Reference Module | Deterministic Contract in Refund Pipeline |
| :--- | :--- | :--- |
| **Policy gate & bound approval** | [`policy-engine.ts`](../../code-examples/src/security/policy-engine.ts) | Allows read-only `lookup_order`; blocks irreversible `issue_refund` (`interrupted_for_approval`); resume requires a single-use `ApprovalGrant` bound to `(sessionId, callId, toolName, fingerprintToolInvocation(toolName, args))` consumed only during execution (`phase !== "precheck"`) |
| **Atomic checkpoints & reload** | [`durable-runner.ts`](../../code-examples/src/runtime/durable-runner.ts) | Captures `pendingToolCall` from real `tool_call_blocked` events, saves via `temp + fsync + rename`, fails closed on corrupted JSON, and reloads into fresh instance `storeB` |
| **Cross-session idempotency** | [`durable-runner.ts`](../../code-examples/src/runtime/durable-runner.ts) | Keys global effect ledger by injective `(tenantId, immutableRequestId)`—**never** mutable `amountUsd`—writes `pending` before side effect, allows retry after `isError: true`, requires `reconcile()` on crash |
| **Append-only audit log** | [`event-store.ts`](../../code-examples/src/runtime/event-store.ts) | Serializes cross-process JSONL appends with Lamport Bakery file locks and strict monotonic `seq` across both phases (24 persisted events) |
| **AG-UI 1.0 streaming** | [`ag-ui-stream.ts`](../../code-examples/src/protocols/ag-ui-stream.ts) | Emits baseline `STATE_SNAPSHOT`, routes approvals (`/pendingApproval`) separately from denials (`/blockedToolCalls/-`), and emits `outcome: { type: "interrupt" }` on pause (17 frames) |

```ts
// Immutable business-key idempotency inside issue_refund (code-examples/src/examples/enterprise-agent-demo.ts)
async execute(args) {
  // Key by immutable business request ID—NOT mutable amountUsd—so amount tampering cannot create a second refund.
  const key = `refund-req:${String(args.requestId)}`;
  const execOut = await executeIdempotentEffect(store, fallbackCp, key, async () => {
    refundExecutions++;
    return { output: `Refunded $${args.amountUsd} for ${args.orderId} (req=${args.requestId}, tx=TX-8821)` };
  });
  return execOut.result;
}
```

After Phase 2 completes, the demo loads the persisted checkpoint into a third fresh instance (`storeC`) and replays `executeIdempotentEffect` with a throwing fault-guard callback, asserting `replayCheck.replayed === true` and `refundExecutions === 1`:

```json
{
  "firstStopReason": "interrupted_for_approval",
  "secondStopReason": "completed",
  "refundExecutions": 1,
  "storedEvents": 24,
  "agUiFrames": 17,
  "finalCheckpointStatus": "completed"
}
```

**Evidence boundary (scope honesty):** `demo:enterprise` exercises real disk checkpoints, file locks, JSONL logs, bound approval consumption, AG-UI framing, and disk replay using a deterministic `ScriptedModelProvider` and in-memory payment callback. Cross-session `(tenantId, key)` isolation, post-crash `pending` reconciliation, `expiresAt`/`expectedStateHash` rejections, and real two-process OS locks are covered by [`hardening-regression.test.ts`](../../code-examples/tests/hardening-regression.test.ts).

### Full HITL Lifecycle Beyond the Happy Path

Enterprise approvals pause for hours or overnight. Handle all six terminal and recovery branches fail-closed:

| State | Trigger | Control-Plane Action |
| :--- | :--- | :--- |
| **`approved`** | Human signs valid single-use `ApprovalGrant` matching args hash, TTL, and state hash | Atomically consume grant on execution; record idempotent effect |
| **`rejected`** | Reviewer denies with reason | Zero execution; feed structured rejection back or finalize checkpoint as `rejected` |
| **`expired`** | `now > grant.expiresAt` at resume | Fail-closed denial; require fresh re-submission |
| **`withdrawn`** | Customer or initiator cancels before approval lands | Mark checkpoint cancelled; invalidate unused grants |
| **`state_drifted`** | Underlying order mutated during wait (`expectedStateHash !== liveStateHash`) | Block execution; re-fetch order and request fresh approval |
| **`resume_failed`** | Downstream returns `isError: true` or worker crashes mid-call | Retryable `isError: true` does not poison ledger; crash-left `pending` requires `reconcile()` |

> **Field note (Keith): crossing a real HTTP restart boundary (`npm run demo:mcp-lab`).** [`local-hygiene-mcp-demo.ts`](../../code-examples/src/examples/local-hygiene-mcp-demo.ts) moves the entire HITL + idempotency loop across a **real loopback `127.0.0.1` HTTP MCP server shutdown and restart** (and [`zero-mock-mcp-lab.test.ts`](../../code-examples/tests/zero-mock-mcp-lab.test.ts) verifies real OS child-process restart): Server A runs read-only workspace audits (skipping external symlinks and protecting script-referenced files) and pauses on `stage_for_cleanup` (`_to-clean/` staging, never `rm`); Server A shuts down; Server B boots cleanly; the host re-verifies `ToolPinRegistry` SHA-256 hashes against rug-pull mutations before resuming approval; and replaying the same `operationId` over HTTP returns the persisted receipt without double-moving files. For multi-worker production clusters, upgrade local file locks to transactional PostgreSQL ([`code-examples/infra/schema.sql`](../../code-examples/infra/schema.sql) with `lease_epoch` fencing) or dedicated durable engines (Temporal, Restate, DBOS, LangGraph).

**Failure boundary:** Do not attach heavy disk checkpoints and multi-stage HITL workflows to low-latency read-only Q&A or ephemeral local drafts; reserve durability for long-running async work and high-consequence side effects.

---

## 16.4 Progressive Autonomy Playbook (Four-Stage Production Rollout)

Never launch a new transaction or browser agent at full autonomy on day one. Advance through four gated stages (percentage labels illustrate risk release cadence, not benchmark constants):

| Stage | Permission Boundary | Core Telemetry | Promotion Gate & Rollback |
| :--- | :--- | :--- | :--- |
| **L0: Shadow Mode** (0% autonomy) | Mirror real traffic read-only; `preToolUse` logs intercepted writes with zero external side effects | Agreement vs senior humans, policy-block frequency, cost per run | Sustained pass on sampled real-traffic regression evals with zero Trifecta violations; disable flag with zero blast radius |
| **L1: Copilot Drafts** (25%) | Agent gathers multi-source evidence and drafts structured actions; humans approve 100% of writes | Approval rate, handling time, categorized human edit/rejection reasons | Turn top rejection reasons into deterministic policy rules or narrower tool contracts; drop back to L0 on drift |
| **L2: Policy-Bound HITL** (65%) | Auto-execute reversible/low-risk actions; gate high-risk writes with SHA-256 bound single-use `ApprovalGrant` + idempotency | Offline `pass^k`, OTel traces, compliance rate, rubber-stamp rate | Promote only after sustained `pass^k` and low exception rates; one-click revert to L1 |
| **L3: Scoped Autonomy + Kill Switch** (85%) | Allowlist small-value transactions within hard caps, budgets, and rate limits; keep large/irreversible ops permanently HITL | Live transaction SLOs, anomaly alerts, policy violations, unit spend | Config-level per-tool **Kill Switch** reverts to L2 in seconds without redeploying |

---

## 16.5 Five Laws of Production Agent Engineering

Across software engineering ([Chapter 15](./ch15-case-coding-agent.md)), browsers, and enterprise transactions, the entire monograph distills into five durable laws:

1. **Models handle probabilistic reasoning; harnesses enforce deterministic boundaries.** Anything expressible as a schema check, path cage, budget cap, taint rule, or state-machine invariant belongs in host code, not prompt prose.
2. **Manage context like scarce, decaying memory.** Pin static prefixes for KV Cache economics, enforce progressive disclosure and bounded truncation, and offload durable state to files and append-only logs.
3. **Design narrow ACI contracts with explicit side-effect classes.** Favor few orthogonal tools with Poka-Yoke arguments and actionable errors; separate read-only, local-write, external-network, and irreversible actions strictly.
4. **Push security and fault tolerance into the Control Plane.** Isolate untrusted code and web pages in sandboxes, break the Lethal Trifecta structurally, and survive crashes with checkpoints, idempotency keys, and write-once callbacks.
5. **Drive evolution with final-state evals, `pass^k`, and end-to-end tracing.** Grade real external outcomes, track `pass^k` alongside unit cost, and keep the harness thin so stronger future models lift your entire system automatically.

---

## Verify Locally & References

- Run the enterprise HITL refund demo: `cd code-examples && npm ci && npm run demo:enterprise`
- Run the zero-mock HTTP MCP restart lab: `npm run demo:mcp-lab`
- Inspect the PostgreSQL 17 `lease_epoch` schema: [`code-examples/infra/schema.sql`](../../code-examples/infra/schema.sql)
- Continue to [Appendix A: Reference TypeScript Harness Index](../appendix/appendix-a-reference-harness.md) & [Appendix C: Production Launch Security and Reliability Checklist](../appendix/appendix-c-production-checklist.md) · Canonical sources: [Appendix B (150 Primary References)](../../appendix/appendix-b-references.md)
