# Chapter 14: Agent Interaction Engineering

*(Illustrative scenario.)* An engineer runs eight agents at once, and within ten minutes four things go wrong. A refund approval scrolls out of view and is approved three hours later against a changed order. A phone approval leaves the desktop card clickable, nearly refunding twice. "Don't touch the database!" shows as "sent" while the agent finishes every queued write. During a CAPTCHA takeover, a late agent click clears and submits the form. The model understood every instruction, and the protocol dropped nothing. **What failed was that observation, steering, approval, delivery, and control handoff had never been modeled as deterministic state machines.**

The Preface's first belief is *heavy outside, light inside*. Chapters 1–13 built the inside. This chapter builds the outside, **without adding a fourth layer**. It stays within `Model + Harness + Control Plane`, seen from the human operator's side.

## 14.1 Why a Chatbox Is Not Enough

Chat with streaming Markdown was built for stateless Q&A. Applied to long-running, parallel agents that change code and money, it fails in six ways (heuristic):

1. **State is buried in the timeline.** Approvals, questions, and errors scroll away under logs.
2. **One input box carries three control semantics.**

| Operator intent | Primitive | What the UI must say |
|---|---|---|
| Change direction after this batch | `steer` | Queued; takes effect after the current tool batch |
| Stop now | `interrupt` (two-phase) | Stopping; draining in-flight work; Force stop after timeout |
| Never touch the database from now on | `revoke_capability` | Enforced pre-execution; in-flight actions checked |

   [Chapter 2](./ch02-minimal-agent-loop.md)'s `SteeringQueue` injects language into the next turn and **cannot stop calls already dispatched**. Negotiated direction can live in prompts. Hard lines belong in a deterministic `preToolUse` hook.
3. **No artifact anchors**, so review means digging through chat.
4. **One-way doors force rubber-stamping.** Without checkpoints, worktrees, and undo, teams add a confirmation to every step, and operators quickly fall into reflexive clicking without reading arguments. Anthropic's August 2026 study (Appendix B) makes the cost concrete: users approve **97%** of manual permission prompts, and across **1,053 paid testers** humans caught only **13.6%** of swapped dangerous commands—dropping from ~**17%** early in a session to ~**5%** after **50+ prior prompts** (ASI09, [Chapter 9](./ch09-security-and-least-agency.md)).
5. **Operators become tab pollers** at eight concurrent agents.
6. **Trusting the model's self-report.** "Refund sent" rendered from model prose, not tool receipts, eventually produces state divergence nobody can trace.

## 14.2 The Coordinate Plane and the Reversibility Exchange Law

Start from engineering coordinates, not widgets: presence, surface, ownership, reversibility, concurrency, latency. The two that matter most, **Presence × Consequence** (in session / supervising / away / unattended × read-only / locally reversible / compensable / irreversible), form a 4×4 map.

![Human-Agent Interaction Coordinate Plane, IOM, and UI Projection](../../assets/diagrams-en/en-ch14-interaction-iom-and-ui-projection.svg)

> **Reversibility Exchange Law (heuristic):** each level of reversibility you add to an action through engineering (irreversible to compensable to locally reversible) lets you lower its synchronous approval bar by the same amount.

`rm -rf` is irreversible and needs approval. "Move to `_to-clean/` staging" is locally reversible and can be reviewed afterward ([Chapter 16](./ch16-case-browser-and-enterprise.md)). Editing `main` is irreversible. A **Git worktree plus per-turn hidden checkpoints plus a draft PR** lets a coding agent run unattended for twenty minutes. A **5-second undo** turns a send into a draft. The `t3code` repository's `AGENTS.md` says it about UI state: *"Every way in needs a way out and a way to see it… A one-way door is a bug."* Checkpoints, worktrees, session trees, and undo are not decoration. They are infrastructure that buys autonomy legitimately.

**Eight invariants:**

1. What you see is real: success comes from deterministic events only.
2. Four-state commitment: `pending → answered → delivered → executed`, plus `delivery_failed`. A click is not a side effect.
3. Every input has a `commandId`, target session, and revision.
4. Attention is scarcer than tokens: alert only on decision needed, error, or delivery.
5. Never hide red lines: pending requests and terminal or run-level errors survive every disclosure level.
6. One controller per shared resource, enforced by monotonic `epoch` and a `draining` barrier.
7. Four blocking request kinds stay separate: answering "use production" never authorizes deleting the production database.
8. Honest boundaries: mark `not_resumable`, state truncation ranges, and make headless `confirm()` return `false`.

## 14.3 Five First-Class Interaction Objects and Four Channels

Drawing on `pi`, `t3code`, and the Codex App Server (`Thread → Turn → Item`), the control plane maintains five **Interaction Object Model (IOM)** objects:

1. **`Status`**: an attention projection, `idle | working | blocked{...} | done | error`. `pi` reports `permission | question | auth` blocks via `OSC 7501` with a privacy allowlist (title, session name, first error line, never prompts). This book adds `secret` and `takeover`.
2. **`Request`**: a persisted blocking entity, not transient component state. Following `t3code`'s `OrchestrationV2RuntimeRequest`, each request carries `status` and `responseCapability` (`live | message | not_resumable`). *Book extension:* `expiresAt` and four-state delivery tracking.
3. **`Artifact`**: addressable output (plans, per-turn diffs that exclude `git pull`/`rebase` noise, canvases), with monotonic revisions and comment anchors.
4. **`Steering Input`**: a command queue with delivery semantics. The same `commandId` with the same payload is a retry and is deduplicated. The same `commandId` with a different payload is rejected as a conflict. A new `commandId` with the same text is an intentional repeat.
5. **`Control Lease`**: co-driving of shared resources. `t3code`'s `SessionControl` serializes a drain queue and checks an internal `epoch` (exposed as `generation`). *Book extensions:* an explicit `phase: "draining"` immediate-reject barrier and a mandatory integer `domRefVersion` on every agent action.

A client is a projection, not a second source of truth:

`Client View = Project(Authoritative State, Principal Scope, Client Capabilities) + Local Uncommitted Draft`

**Four logical channels:** (1) **commands** (`steer`, `interrupt`, `approve`, `decline`, `answer`, `take_control`) with idempotent `commandId`s, identity injected by a trusted ingress layer, and explicit receipts; (2) **fact events**, ordered and durable, with AG-UI cursors and snapshot resume ([Chapter 13](./ch13-open-protocol-stack.md)); (3) **ephemeral display** (token deltas, logs) that is non-blocking and bounded, so a slow client never back-pressures the loop; and (4) an **out-of-band secret channel**. Secrets never go through chat. A native masked input stores them in an isolated vault, and history keeps only a single-use opaque `SecretRef` bound to session and request, burned after reading and expired automatically. `tool_only` delivery passes the value to a tool in memory and is invisible to model and logs. `private_temp_file` delivery (`0600`) requires path isolation so an open shell cannot read the value back.

In `pi`, extension UI is a pixel-free intent port (`select`, `confirm`, `input`, `notify`). In a TUI it draws a dialog. Headless, `confirm` returns `false`. Under `t3code`'s RPC mode, `confirm()` becomes a persisted approval on desktop and mobile, and the answer flows back.

## 14.4 Six Interaction Shapes, Briefly

- **CLI/TUI** (Pi, Claude Code, Codex CLI): frame-coalesced logs that never steal focus; `Enter` to steer, `Alt+Enter` to queue a follow-up; per-tool previews with a global `Ctrl+O` toggle. *Failure:* headless `confirm()` hangs forever.
- **IDE / multi-session workbench** (T3 Code, Cursor): an attention inbox (Pinned / Active / Working / Snoozed / Settled) where approvals and errors rise immediately, even from Snooze; four disclosure levels (`show_all`, `hide_successful`, `hide_all`, `zen`); plan mode kept orthogonal to runtime permissions. *Failure:* treating plan approval as blanket write authorization.
- **Canvas / generative UI** (A2UI, MCP Apps): `baseRevision` patches; revisions **increase even on undo**, which prevents ABA overwrites; MCP App context write-backs are `untrusted_external`.
- **Async / IM / PR**: one silent, in-place card; delivery lists verified and unverified items.
- **Browser / high-risk HITL**: *what is authorized* (approval) and *who controls the page right now* (takeover) are separate state machines; `Always` is disabled for irreversible actions.
- **Voice** (boundary only): dictation goes into a draft; irreversible actions always escalate to a visual card.

## 14.5 Symptoms vs. Root Causes

| UI symptom | Root cause fix |
|---|---|
| Duplicate approvals across devices | Persisted `Request`, atomic single-winner resolution per `requestId` |
| Approved but agent stalled | Split `answered` from `delivered`; keep the answer and mark `delivery_failed` |
| "Don't touch the DB" ignored | `revoke_capability` enforced by `createInteractionExecutionHook` at `preToolUse` |
| Logs stall the backend | `NonBlockingDisplayChannel` drops stale frames |
| CI hangs | `UiIntentPort` with `hasUI === false` makes `confirm()` return `false` |
| Late agent click during human login | `SharedResourceControl`: `draining`, `epoch + 1`, `domRefVersion + 1` on release |
| Secrets in logs | `OutOfBandSecretVault` with single-use `SecretRef` |

At `T+0ms`, the phone approves a $240 refund: the request is `pending`, unexpired, and its hashes match, so it moves to `answered` and a single-use grant is issued. At `T+45ms`, the desktop's late click gets `already_answered`. At `T+90ms`, delivery blips to `delivery_failed`, a retry reaches `delivered`, and the receipt yields `executed`. At `T+200ms`, a human takes the browser: `draining = true` and `epoch: 1 → 2`. At `T+240ms`, release moves `epoch: 2 → 3` and `domRefVersion: 1 → 2`, so a late click carrying the old values is rejected. **Zero stale-generation executions.**

```ts
take(newOwner: Exclude<ResourceOwner, "unclaimed">): Promise<ResourceControlState> {
  if (this.draining) {
    return new Promise((resolve) => { this.queuedHandoffs.push({ newOwner, resolve }); });
  }
  this.draining = true;
  this.epoch += 1;
  if (this.inFlight === 0) {
    const snap = this.commitOwnerTransition(newOwner);
    this.draining = false;
    return Promise.resolve(snap);
  }
  return new Promise((resolve) => { this.activeDrainTarget = newOwner; this.activeDrainResolve = resolve; });
}
```

## 14.6 Deterministic UI Information Architecture (`ui-projection.ts`)

Concurrency alone fails if 40 raw events bury the operator or `| sh` hides at the end of a command. [ui-projection.ts](../../code-examples/src/interaction/ui-projection.ts) implements the display layer as pure functions.

**Four visibility levels, cut server-side at outbound projection (never CSS):**

| Level | Rule | Content |
|---|---|---|
| L0 always visible | Bypasses folding, collapse, Snooze | Pending approvals, questions, takeover and secret requests, terminal and run-level errors, the running tool with its cancel button |
| L1 default summary | First screen | Final answer, folded turn summary, net changed files, revision-bound evidence, context and cost (unknown shown as `"?"`) |
| L2 collapsed | On demand | Read-only exploration, finished thinking, self-healed mid-turn errors, full output |
| L3 never shown | Stripped before leaving the control plane | `SecretRef` values, system prompt and policy internals, model-only truncation notes, host stack frames, cross-tenant payloads |

**Group read-only steps before applying disclosure filters.** `projectTimeline` runs: authoritative snapshot, normalization, fail-closed grouping, then disclosure filtering. If you filter first, `read A → write B → read C` collapses into one exploration group and the write boundary disappears. Grouping requires `sideEffect === "read_only"`, a completed `ok` result, no pending state, and the same `turnId`. Any write, `bash` or unclassified tool, running tool, error, request, or turn change closes the group. Group IDs are `grp:${first.id}`, so expansion state survives streaming. `mergeStreamingEntry` enforces a non-negative safe-integer `updateSeq` and locks terminal states, so a late `running` frame cannot revive a finished tool.

**Anti-deception approval cards** (`projectApprovalCard`) use head-plus-tail middle truncation so `| sh` stays visible. The pattern comes from `t3code`, which keeps the last 4,000 characters of payloads over 100,000. The reference implementation defaults to a 4,000-character preview whose last quarter is reserved for the tail, with an explicit `[N chars omitted in middle; ends with:]` marker. Invisible and BiDi characters are escaped visibly, as `[U+202E]`, never rendered or silently dropped. `NaN` and `Infinity` are rejected on both request creation and projection, because `JSON.stringify` would show them as `null`. Own `"__proto__"` keys are preserved. Primary buttons are only `Decline` and `Approve`. `Always` is disabled for irreversible actions, and a high-risk truncated card requires reading the full text before approval unlocks.

**Revision-bound delivery evidence** (`projectDeliverySummary`, a book extension) computes the net change from baseline (temporary creates and deletes cancel out) and accepts only checks that match the current `artifactRevision`. Older passes become `stale_revision`. An empty checklist reports `unknown_scope`, and known failures report `partial_or_failed`.

**Cross-bucket deduplicated inbox badges** (`projectInboxBadges`) deduplicate by `(sessionId, requestId)`, merge monotonically (`delivered > delivery_failed`), scan every bucket including `snoozed` and `settled`, keep the maximum `readCursor`, and fold folder dots by `attention > failed > unread > working > quiet`.

Three visual voices stay distinct: **system facts** (from receipts, never inferred by scanning model text for failure words), **model narration** (quarantined in a sanitized `untrustedNote` on cards), and **human controls**.

## 14.7 Seven Interaction Metrics

| Metric | Signal |
|---|---|
| Time to first verifiable feedback | Cold sandboxes, retrieval, queueing |
| Interruptions per productive hour | Add reversibility |
| **Rubber-stamp rate**: approvals clicked within **`<2s`** (*heuristic*; cf. 2026 study: 97% approval baseline, ~5% human catch rate after 50+ prompts) | Operators approving on reflex; cut low-value prompts via reversibility and triage |
| L0 first-screen coverage (*heuristic*) | Below 100% means a leak in folding |
| Undo / rollback rate | Review cost and intent mismatch |
| Dead notification rate | Gaps in notification gating |
| **Stale-generation executions** | **Hard red line: must be exactly 0** |

## 14.8 Reference Implementation

[src/interaction/](../../code-examples/src/interaction/contracts.ts) has six zero-dependency modules: [interaction-controller.ts](../../code-examples/src/interaction/interaction-controller.ts) (`InteractionRequestStore`, `InteractionCommandQueue`, `OutOfBandSecretVault`, `createInteractionExecutionHook`), [resource-control.ts](../../code-examples/src/interaction/resource-control.ts), [ui-intent.ts](../../code-examples/src/interaction/ui-intent.ts), [attention-and-artifact.ts](../../code-examples/src/interaction/attention-and-artifact.ts), and `ui-projection.ts`. [interaction-engineering.test.ts](../../code-examples/tests/interaction-engineering.test.ts) covers invariants `H01`–`H26`, including a 100-iteration mutual-exclusion stress probe across handoffs. The in-memory store demonstrates the invariants. With multiple replicas, put the `pending → answered` conditional update and the outbox record in one transaction ([Chapter 8](./ch08-control-plane-and-durability.md)).

`npm run demo:interaction` reports, among others: `steeringDuplicateDetected: true`, `questionExecutableAsGrant: false`, `irreversibleAlwaysBlocked: true`, `revokedToolBlockedAtExecution: true`, **`staleEpochAgentClickBlocked: true`** (`postReleaseDomRefVersion: 2`), `secretLeakedInEvents: false`, `headlessConfirmDefault: false`, `approvalCardTailPreserved: true`, and `inboxFolderDot: "attention"`.

**Skip all this** for one-off read-only scripts and fixed CRUD forms.

> **Field note (Keith): "Can I go get coffee?"** Trust comes from three moments: I can tell at a glance which agents are fine and which are waiting; a `steer` or a checkpoint rollback fixes a drift; and at money, deletion, or a CAPTCHA, the agent stops with raw arguments in front of me or hands over control cleanly. Leave safely, come back anytime, understand at a glance, undo, take over: that is heavy outside, light inside.

> **2026 ecosystem snapshot.** Enduring: the coordinate plane, reversibility exchange, IOM, four channels, four-state approvals, `epoch`/`draining` co-driving, and L0–L3 projection. Time-bound: `pi@cb45898` and `t3code@42444929` anchors, Anthropic's Aug 2026 Auto Mode study, AG-UI, A2UI, MCP Apps (`SEP-1865`), and the Codex App Server. See [Appendix B](../../appendix/appendix-b-references.md).

## Exercises

1. Move `this.epoch += 1` in `take()` until after the drain finishes and watch `H10`–`H12` fail (specifically the `H11` in-flight drain epoch assertion in [`interaction-engineering.test.ts`](../../code-examples/tests/interaction-engineering.test.ts), where the stale action observes epoch `1` instead of `2`).
2. Move disclosure filtering ahead of grouping in `projectTimeline()` and watch `H19`–`H20` fail on `read → write → read`.
3. Place one of your high-frequency confirmations on the coordinate plane, design a reversibility upgrade, and estimate how many `<2s` approvals it removes.

Related: [Appendix A](../appendix/appendix-a-reference-harness.md), [Appendix C](../appendix/appendix-c-production-checklist.md).
