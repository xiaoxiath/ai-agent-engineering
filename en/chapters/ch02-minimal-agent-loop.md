# Chapter 2: Minimal Agent Loop and Deterministic Harness Kernel

At 3 a.m., a troubleshooting agent hits a read-only permission error on a migration and retries the identical command until morning. There is no step limit and no repetition check, and the gateway dropped the connection without propagating cancellation, so the headless agent burns the month's quota. The postmortem finds one 600-line file with model calls, auth, logging, and business logic in a single `try/catch`. *(Illustrative scenario.)*

A production kernel should be the opposite: **small enough to read in minutes, with every stop state enumerated, errors handled in clear layers, and all policy, audit, and UI coupling pushed out to hooks and an event stream.**

## 2.1 From ReAct Text to Native Tool Calling

The loop descends from **ReAct** (Yao et al., 2022), which interleaved Thought, Action, and Observation, originally parsed from text with fragile regexes. Today's models use **native structured tool calling**: a `toolCalls` array of `{ id, name, arguments }`, answered by `role: "tool"` messages carrying the matching `toolCallId`. Think fetch-decode-execute-writeback, with a probabilistic model as the ALU and an append-only `messages` list as memory.

Production differs from a prototype by four guardrails around a minimal loop: **a stable prefix, runaway circuit breakers, layered errors, and composable extension points.**

### Start with 44 lines

Before reading the ~850-line production kernel, open [minimal-50-line-loop.ts](../../code-examples/src/examples/minimal-50-line-loop.ts) and run `npm run demo:minimal`. The core function `runMinimalLoop` is 44 lines (107 with the demo). It has no hooks, compaction, or approvals, only four steps: **call the model; if there are no tool calls, finish; refuse abnormal-finish batches; run the tools and append `role: "tool"` observations.**

```ts
const calls = res.message.toolCalls ?? [];
if (calls.length === 0) {
  return { finalOutput: res.message.content, steps: step, messages };
}
if (res.finishReason === "length" || res.finishReason === "content_filter" || res.finishReason === "error") {
  throw new Error(`Refusing to execute tool calls after abnormal finishReason="${res.finishReason}"`);
}
```

Once these lines make sense, every guardrail in [agent-loop.ts](../../code-examples/src/core/agent-loop.ts) has an obvious reason for existing.

## 2.2 Inside the Production Kernel

![Deterministic Agent Loop Lifecycle and Dual-Queue Steering](../../assets/diagrams-en/en-ch02-agent-loop-lifecycle.svg)

### Initialization: dedupe, code-point sort, defer

Before the first step, `runAgentLoop` does three things:

- **Rejects duplicate tool names** with `Duplicate tool registration`, so a later registration cannot silently shadow an earlier one.
- **Sorts tool definitions by Unicode code point** (`compareCodePoint`), not `localeCompare`. Prompt caching depends on a byte-identical prefix, and locale-dependent ordering of case, underscores, and hyphens can produce different tool orders on different hosts, invalidating every cached token after the tools block.
- **Filters `deferred: true` tools** out of the resident prefix and keeps a separate `activeToolNames` list, so error messages never leak hundreds of deferred tool names (Chapters [3](./ch03-context-and-kv-cache.md) and [4](./ch04-tools-aci-and-skills.md)).

### The step pipeline

Each step runs: cancellation check, `step_started`, `beforeModelCall`, `model_call_started`, `provider.generate`, usage accounting and `model_responded`, cancellation check. An outer `try/catch` routes hook or listener throws through `finish("error", ...)`, which still emits `run_finished`.

- **An explicit ceiling.** `step <= maxSteps`, never `while (true)`. The default `maxSteps = 12` is a heuristic: 5–8 for light flows, 30–50 for refactors.
- **End-to-end `AbortSignal`.** The signal is checked at every await point and passed to `provider.generate` and to each tool's `ctx.signal`.
- **Distinguished abort reasons.** `beforeModelCall` can return `stopReason: "budget_exceeded"` or `"hook_aborted"` (the default), so not every policy stop gets blamed on budget. If the hook compacted context, the loop continues with the returned `messages`.

### INV-01: zero tools on truncated or abnormal finishes

After a response arrives, usage is recorded (split by 5-minute and 1-hour cache writes) and the assistant message is appended. Before any tool runs, two dangerous cases are blocked:

| Abnormal finish with `toolCalls` | Why naive loops fail | Kernel behavior |
|---|---|---|
| `finishReason === "length"` | A lenient streaming JSON parser can auto-close brackets, producing schema-valid but half-written arguments that corrupt files | Execute nothing; back-fill paired `[TRUNCATED_TOOL_CALL]` errors so the model can re-emit full arguments |
| `"content_filter"` or `"error"` | Compatible gateways may forward buffered partial `tool_calls` past a moderation stop | Execute nothing; back-fill paired `[ABNORMAL_MODEL_FINISH]` results; stop with `"error"` |

With zero tool calls, the loop still does not assume success: `"length"` maps to `"truncated"`, a filter or upstream error (or a claimed `"tool_calls"` with an empty array) maps to `"error"`, and only a clean `"stop"` that passes the steering queue and `onTurnEnd` returns `"completed"`. No magic `"FINAL ANSWER:"` strings. This is conformance invariant `INV-01`.

### INV-02: the doom-loop guard and zero orphans

Each requested call first emits `tool_call_requested`, so trajectory graders see the attempt whether they read events or messages. Then the doom-loop guard computes a SHA-256 signature over the tool name and recursively code-point-sorted arguments. After `maxRepeated` identical consecutive signatures (default 3, a heuristic), the loop back-fills `[DOOM_LOOP_ABORTED]` for the current batch and stops with `"doom_loop"`. If an `AbortSignal` fires mid-batch, every unpaired call gets an `[ABORTED]` result. Model APIs reject an assistant tool call with no matching result with HTTP 400, so **zero orphaned `tool_call_id`s** is conformance invariant `INV-02`.

The guard only catches exact repetition. Periodic oscillation (`page=1`, `page=2`, `page=1`) or trivial whitespace changes slip through. Combine it with `maxSteps`, token budgets ([Chapter 11](./ch11-observability-and-economics.md)), and wider-window repetition detection.

### Two-phase batch authorization

Models often emit several calls per turn, and that creates two competing requirements:

1. **No partial side effects.** If `write_file` runs and then `send_email` triggers approval, half the batch has already happened.
2. **Live in-batch taint detection.** In a session already exposed to untrusted content, a batch `[read_crm, http_post]` passes a one-time precheck because nothing private has been read yet. Once `read_crm` runs, `http_post` completes the lethal trifecta within a single assistant turn.

The `preToolUse` context therefore carries `phase?: "precheck" | "execute"`:

- **Phase A, batch pre-authorization.** Before any side effect or `tool_call_started`, every call in the batch is evaluated with `phase: "precheck"` against a raw argument snapshot. Any `ask_human` emits `tool_call_blocked` with `requiresApproval: true` and exits with `interrupted_for_approval`, leaving zero partial side effects. `deny` decisions are recorded for back-fill. Prechecks never consume single-use `ApprovalGrant`s.
- **Phase B, live re-check and atomic consumption.** For multi-call batches, each item is re-checked against the live `messages` updated by earlier results, so the second call in `[read_crm, http_post]` is denied with `[POLICY_DENIED]`. Right before `registered.execute()`, `preToolUse` runs again with `phase: "execute"` from the original raw snapshot, and the final arguments are re-validated against the schema. This prevents non-idempotent `modifiedArgs` from compounding across phases and lets synchronous hooks revoke or consume a grant with no microtask gap.

On resume after approval, the control plane must pair a `role: "tool"` result with every ID in the stored assistant message ([Chapter 8](./ch08-control-plane-and-durability.md)).

### The nine-state `StopReason`

| `StopReason` | Trigger | Control plane action |
|---|---|---|
| `completed` | No tools and `finishReason === "stop"` | Deliver and archive |
| `truncated` | No tools and `finishReason === "length"` | Never count as success; continue, raise the limit, or flag for review |
| `max_steps` | Ceiling reached | Offer more steps or human takeover |
| `doom_loop` | Identical signature repeated to threshold | Stop and keep the sample for tool or prompt fixes |
| `budget_exceeded` | `beforeModelCall` with that `stopReason` | Quota notice or downgraded routing |
| `hook_aborted` | `beforeModelCall` abort (default) | Policy-specific handling, accounted separately from budget |
| `interrupted_for_approval` | `ask_human` in Phase A or the Phase B re-check | Checkpoint, push approval, pair all IDs on resume |
| `aborted` | External `AbortSignal` | Clean up; never reported as `error` |
| `error` | API failure, filter or error finish, hook or listener throw | Back off, fail over, or page |

## 2.3 Layered Errors: Feed Back or Break

Throwing on every tool error turns a self-correcting reasoner back into a brittle script. Swallowing everything, including auth failures and approval-level actions, is just as dangerous.

**Layer 1: recoverable semantic errors are fed back.** Phase B runs, in order: a cancellation check (with `[ABORTED]` back-fill); Phase A denials written as `[POLICY_DENIED]`; the live multi-call re-check; three pre-execution gates (`[INVALID_ARGUMENTS]` from `rawArgumentsError`, `[TOOL_NOT_FOUND]` listing only `activeToolNames`, and Poka-Yoke schema validation via `validateToolArgs` from [registry.ts](../../code-examples/src/tools/registry.ts)); controlled execution whose `catch` checks for abort before reporting `[TOOL_EXECUTION_ERROR]`; `truncateToolOutput` at 8,000 characters by default; and finally `postToolUse` with `offloadedPath` and `provenance` preserved. Failed gates skip `postToolUse`. Error text is itself an interface for the model: short, readable, and actionable.

**Layer 1.5: recoverable infrastructure errors (classified for an outer controller).** `runAgentLoop` itself catches provider throws and exits with `stopReason: "error"`—it does not compact or retry internally. Instead, `classifyModelError` in [steering-queue.ts](../../code-examples/src/core/steering-queue.ts) returns structured recovery advice (`category`, `retryable`, `triggerCompaction`, `suggestedBackoffMs`) for an outer controller or supervisor loop to act on:

- **HTTP 413 takes precedence** and maps to `payload_too_large` (`retryable: false`, `triggerCompaction: false`). Oversized multimodal payloads such as base64 images can exceed transport limits while the token window has plenty of room. Compacting text or retrying unchanged just hits the same wall. Cap bytes at ingress ([bounded-request-body.ts](../../code-examples/src/gateway/bounded-request-body.ts)) and rebuild a smaller request.
- **`context_overflow`** (`prompt is too long`, `context_length_exceeded`) returns `triggerCompaction: true` so the outer controller can run one compaction pass and **at most one retry**.
- **Rate limits mentioning tokens are not overflow.** Bedrock's `"Too many tokens, please wait before trying again"` is a 429 and maps to `rate_limit_retryable`. A naive regex would send it to the compactor and throw away context. Spend exhaustion (`enforced_spend_limit_reached`, `insufficient_quota`) maps to `spend_limit_exhausted` (`retryable: false`) so the outer controller stops immediately.

**Layer 2: unrecoverable boundary errors break the loop.** The rule: **if the model can fix the problem by choosing a different legal action, feed the error back. If it crosses a resource line, an approval line, or reflects infrastructure failure, stop.**

| Error | Handling |
|---|---|
| `TOOL_NOT_FOUND`, `INVALID_ARGUMENTS`, `TOOL_EXECUTION_ERROR`, `POLICY_DENIED` | Feed back with a precise hint |
| `length` or abnormal finish with tool calls | Zero execution, paired back-fill (`error` for abnormal finishes) |
| 429, 529, overflow, 413 | Layer-1.5 classification |
| `ask_human` | Stop with `interrupted_for_approval` |
| Text-only truncation, API errors, hook throws, budget, doom loop, steps, abort | Stop with the matching `StopReason` |

## 2.4 Hooks and Events: Complexity Outside the Loop

Two orthogonal pipelines carry everything else. **Lifecycle hooks** are the security checkpoint: they sit in the path and can allow, rewrite, deny, or pause. The **EventBus** is the flight recorder: one-way, read-only, append-only.

```ts
export type PreToolDecision =
  | { readonly action: "allow"; readonly modifiedArgs?: Record<string, unknown> }
  | { readonly action: "deny"; readonly reason: string }
  | { readonly action: "ask_human"; readonly reason: string };
```

[hooks.ts](../../code-examples/src/core/hooks.ts) defines `beforeModelCall`, `preToolUse`, `postToolUse`, and `onTurnEnd`. `composeHooks` chains them in registration order. For `preToolUse`, `composeHooks` stays strictly synchronous whenever every composed `preToolUse` hook is synchronous (avoiding extra microtask gaps across the execution boundary), whereas the composed `beforeModelCall`, `postToolUse`, and `onTurnEnd` wrappers are `async`. `preToolUse` short-circuits fail-closed: the first `deny` or `ask_human` wins, and no later hook can override it. Register argument normalization hooks *before* security hooks. The reverse order is a TOCTOU bypass, where policy approves the old arguments and the tool runs with rewritten ones.

[events.ts](../../code-examples/src/core/events.ts) defines a discriminated union of strongly typed events (`run_started`, `step_started`, `model_call_started`, `model_call_failed`, `model_responded`, `tool_call_requested`, `tool_call_started`, `tool_call_blocked`, `tool_call_completed`, `context_compacted`, `run_finished`). Each carries `sessionId` and `timestamp`. `EventBus.emit` makes a `structuredClone` snapshot before dispatch, so a listener cannot mutate `effectiveCall.arguments` after policy has approved them. Listeners are awaited in order, which keeps ordering strict but lets a slow webhook stall the run. *Architectural inference:* in production, split listeners into critical synchronous sinks and isolated asynchronous sinks with bounded queues.

## 2.5 Mid-Run Steering: Dual Queues and the Stop Hook

Users interrupt ("output JSON instead") and queue work ("summarize after the fix"). Pushing a message straight into `messages` can split `assistant(toolCalls)` from its results, which returns HTTP 400.

`SteeringQueue` in [steering-queue.ts](../../code-examples/src/core/steering-queue.ts), modeled on the dual-queue design of `earendil-works/pi@cb45898`, accepts only `user` or `system` messages and supports `"one-at-a-time"` (default) and `"all"` delivery:

- **`steer()`** is injected only after the whole current tool batch is closed and paired, never mid-batch. A steer that arrives during a text reply or an async `onTurnEnd` keeps the loop running for another turn.
- **`followUp()`** is consumed only when the agent would otherwise stop cleanly, steering and `onTurnEnd` have both released, and step budget remains. It is never drained on the last step or after cancellation.

**`onTurnEnd`** is a Stop Hook. When the assistant tries to finish, the control plane can check whether tests actually ran and return `{ action: "continue", injectMessage }`. The kernel keeps `stopHookActive` set across tool calls during the continuation and resets it only on new steering or release, so hooks can cap self-checks. When implementing a Stop Hook as an external shell script (illustrated by Claude Code's Dec 2026 `.claude/hooks/on-stop.sh` playbook in Appendix B), guard three production traps: (1) **exit-code translation (host contract)**—test runners exit `1` on failure, which Claude Code treats as a broken hook rather than a failed check, showing an error notice and letting the session finish without retrying; translate check failures explicitly to **`exit 2`** with diagnostics on `stderr` and a non-empty `stdout` marker (such as `echo "Checks failed"`, since empty `stdout` plus `"no such file"` on `stderr` can be misclassified as a missing script); (2) **execution-domain gating**—because local hooks run *outside* the command sandbox, gate test hooks to isolated cloud sessions (`[ "$CLAUDE_CODE_REMOTE" = "true" ] || exit 0`) so test dependencies cannot reach host secrets; and (3) **retry recommendation vs. default timeout**—the team recommends bounding retries in the script (its example uses `-gt 3`, blocking stop up to 3 times and allowing exit on the 4th consecutive failure), while Claude Code cancels hooks by default after **10 minutes** and allows the session to stop (add an explicit `timeout` in seconds next to `args`, or move slow checks to CI). Because both retry caps and timeouts can let failing code exit, PR CI remains mandatory before merge. The alternative is an outer clean-context loop (Geoffrey Huntley's "Ralph Wiggum" loop) that restarts with a fresh window and hands state through disk, Git, and failing tests. Prefer it for long deterministic work with complete on-disk state; prefer the Stop Hook when live reasoning state and interjection matter. Note that a natural-language `steer` influences the next turn but is not a policy revocation. Multi-provider control and the interaction object model come in Chapters [8](./ch08-control-plane-and-durability.md), [14](./ch14-agent-interaction-engineering.md), and [15](./ch15-case-coding-agent.md).

## 2.6 Anti-Patterns

Swallowing errors as `"failed"` or dumping stack traces; business branches in the loop instead of `HarnessHooks`; unbounded retries without cancellation; and shuffled tools or top-of-prompt timestamps that silently break caching, which is where [Chapter 3](./ch03-context-and-kv-cache.md) begins.

> **2026 ecosystem snapshot.** Enduring: explicit bounds, cancellation, a multi-state `StopReason`, layered errors, two-phase batch authorization, fail-closed hook composition, bounded stop-hook contracts, and snapshot-isolated events. Time-bound: Claude Agent SDK hooks, Claude Code's Dec 2026 `on-stop.sh` host contract (`exit 2`, `CLAUDE_CODE_REMOTE`, 10-minute default cancel) and team-recommended 3-try script cap, OpenAI Agents SDK guardrails and `RunState`, LangGraph checkpointers, and OpenTelemetry GenAI conventions. Sources are in [Appendix B](../../appendix/appendix-b-references.md).

## Exercises

1. Write a `postToolUse` redaction hook for `sk-[A-Za-z0-9]+` and assert that it never runs for a Phase A denial.
2. In [steering-and-gateway.test.ts](../../code-examples/tests/steering-and-gateway.test.ts) and [hardening-regression.test.ts](../../code-examples/tests/hardening-regression.test.ts), confirm zero tool executions on abnormal finishes, `steer()` delivered only after a batch closes, and zero orphans on abort.
3. Wrap `createPolicyHook` with a recorder of `(toolCall.name, phase)` pairs. Confirm that an approval-triggering batch never reaches `"execute"`, and that `[read_crm, http_post]` is blocked in the Phase B re-check.

See [Appendix A](../appendix/appendix-a-reference-harness.md) for the full kernel walkthrough and [Appendix C](../appendix/appendix-c-production-checklist.md) for the loop checklist.
