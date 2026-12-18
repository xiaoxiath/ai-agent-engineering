# Chapter 8: Control Plane, Event Sourcing, and Durable Execution

A payment service accepts a $180 refund. The worker dies before it records the receipt or acknowledges the queue message. Thirty seconds later, a replacement worker receives the same request. The customer has already been paid. What evidence can the replacement use to decide whether to call the payment service? *(Illustrative scenario.)*

Three records answer different questions. An event log records what the harness observed. A checkpoint tells a replacement where to resume. A business ledger identifies the operation across sessions and tells the replacement when it must consult the payment service. Preserving the conversation alone leaves the most expensive question unanswered.

## 8.1 Put recovery outside the loop

For an engineering estimate, assume independent steps with identical success probability `p`. The probability of completing all `n` steps on the first attempt is `p^n`. At `p = 0.95`, six steps yield 73.51%, twelve yield 54.04%, and twenty yield 35.85%. Production failures can be correlated. Also distinguish steps within a run from repeated trials of one task. `pass^k` requires every trial to pass, while `pass@k` asks whether at least one passes.

A restart at step fifteen pays for fourteen completed steps a second time. A long approval wait may also expire the prompt cache. In the book's [pricing breakdown](./ch11-observability-and-economics.md), a cached read costs 0.1 times the base input rate, a five-minute write costs 1.25 times, and an hour-long write costs twice the base rate. Preserve append-only prefixes and checkpoint the result of compaction. Regenerating a summary on replay spends tokens and can change later decisions.

| Responsibility | Harness | Control plane |
|---|---|---|
| Lifetime | One uninterrupted execution window | Entire session and business transaction |
| State | Current messages, counters, calls | Events, checkpoints, effect receipts |
| Failure | Report tool errors and stop runaway loops | Detect dead workers and schedule recovery |
| Approval | Interrupt before effects | Persist the request, release compute, route the decision |
| Delivery | Emit events to an in-process bus | Project client streams and track asynchronous tasks |
| Scale | Disposable workers | Shared storage and exclusive session ownership |

The [agent loop](../../code-examples/src/core/agent-loop.ts) preauthorizes a batch before dispatch. If a preflight hook returns `ask_human`, the loop emits `tool_call_blocked` and stops with `interrupted_for_approval`. No sibling effect in that batch has started. Persist `waiting_human_approval` and `pendingToolCall` before releasing the worker. The eventual approver may reach a different process.

## 8.2 Establish an order that survives a restart

The reference EventStore writes append-only JSON Lines (JSONL). Its implementation, [JsonlEventStore](../../code-examples/src/runtime/event-store.ts), encloses each event in a sequence-numbered record. A per-session queue orders local calls. Under a cross-process lock, each append reads the last valid sequence from disk, adds one, and writes a newline-terminated record. Readers reject duplicate or decreasing sequence numbers.

The `v2.` prefix separates current filenames from legacy base64url names. Lowercase hex encodes the session's UTF-8 bytes without case-folding collisions. Migration verifies ownership record by record and rejects mixed-session histories. Recovery can discard a syntactically torn, unterminated final fragment. A complete final record missing its newline survives repair. A corrupt newline-terminated record stops recovery. Silently skipping it could erase the only evidence of a write.

The [POSIX Lamport Bakery lock](../../code-examples/src/runtime/file-lock.ts) avoids reusing a single lock filename. Each contender atomically publishes a unique choosing marker via a hard link, selects the maximum visible ticket number plus one, publishes its UUID-bearing ticket, then removes its marker. Two directory scans check for live choosers and earlier tickets, breaking ties by filename. A delayed cleanup can remove only the old owner's unique entry. On the same host, only `ESRCH` confirms death. A paused live process retains ownership even if a waiter times out.

> **Scope boundary:** This advisory protocol assumes cooperating processes on local POSIX storage. Avoid extending it to network shares. The event stream is also an audit trail with limited payloads. `model_responded` includes usage and a content preview. Record separate redacted provider fixtures for exact model replay. [Chapter 13](./ch13-open-protocol-stack.md) refines event sequence numbers into frame cursors for reconnecting clients.

## 8.3 Close the gap between two writes

[FileCheckpointStore](../../code-examples/src/runtime/durable-runner.ts) writes a unique temporary file, syncs and closes it, then atomically renames it into place. Missing state and unreadable state require different handling. A missing file can mean a new session. Corrupt JSON must halt recovery. Atomic replacement protects one file. It cannot commit the payment service and local storage together.

![Durable Execution, Idempotency, and Write-Once Callbacks](../../assets/diagrams-en/en-ch08-durable-execution-flow.svg)

Use an immutable business key such as the refund request ID. Moving the request into a fresh conversation must preserve its identity. The pair `(tenantId, immutableBusinessKey)` has an injective encoding in `JSON.stringify([tenantId, idempotencyKey])`. Delimiters inside either string cannot change where the other begins. The file store hashes that encoding with SHA-256 for its `v3.effect.` filename and lock.

```ts
export interface IdempotentEffectRecord {
  readonly tenantId: string;
  readonly idempotencyKey: string;
  readonly sessionId: string;
  readonly status: "pending" | "succeeded";
  readonly result?: ToolResult;
  readonly updatedAt: string;
}
```

The session ID records where the effect originated. It has no role in selecting the lock. Under that lock, `executeIdempotentEffect` consults the authoritative ledger before legacy session data. It verifies tenant ownership, uses `Object.hasOwn` to avoid inherited keys, and excludes contaminated checkpoints even on failure paths. Quiesce legacy writers before upgrading a shared state directory.

| Observation | Required action |
|---|---|
| No receipt or prior intent | Persist `pending` before sending the same business `Idempotency-Key` downstream |
| Confirmed rejection without execution | Clear the intent and preserve same-tenant history. Never cache a retryable error as success |
| Exception, malformed result, or explicitly unknown outcome | Keep `pending`. Require reconciliation on recovery |
| Valid success | Save `succeeded` in the cross-session ledger first, then merge into the checkpoint under a short session lock |
| A later caller finds success | Validate and reuse the receipt, repairing the session mirror if necessary |

After the refund crash, `reconcile()` must obtain a valid remote receipt or authoritative confirmation of nonexecution. The former repairs the ledger with `reconciled: true`. Only the latter permits returning `null` and trying again. A missing probe, timeout, or invalid receipt leaves the intent pending and fails closed. Effectively-once behavior depends on downstream deduplication and this recovery contract. A host-side abort cannot recall a request already delivered. [INV-09](../../code-examples/src/conformance/harness-conformance.ts) checks event ordering and cross-session deduplication. The [recovery tests](../../code-examples/tests/hardening-regression.test.ts) exercise the pending path.

### Freeze the public callback

> **Engineering note:** During a rolling update, two replicas finished the same job. One included delivered command IDs and the other omitted them. A webhook and a polling client could receive different bytes for the same business result. Keep the internal result schema stable and publish a separate write-once object.

[freezeCallback](../../code-examples/src/runtime/immutable-callback.ts) takes defensive snapshots before the first `await`. Otherwise a caller could change the bytes or size limit during storage I/O.

```ts
const baseSnapshot = Uint8Array.from(result);
const maxBytes = options?.maxBytes;
const deliveredSnapshot = deliveredCommandIds !== undefined ? [...deliveredCommandIds] : undefined;
```

Its strict RFC 8259 JSON profile requires an object, fatal UTF-8 decoding, no byte order mark, unique keys at every depth, paired surrogates, finite numbers, and safe integers. Preserve numeric lexemes and compare decimal values without rounding. Reject a base containing the reserved `delivered_command_ids` field. Sort and deduplicate optional IDs. If adding them exceeds the byte limit, retain the exact base bytes. An oversized base fails.

Atomic `putIfAbsent` selects one winner. A loser reads that object, validates its size and optional list, and compares the underlying result against its snapshot. A missing or inconsistent winner is an integrity failure. Both delivery paths use the stored bytes and their SHA-256 digest.

### Distinguish receipts from current state

For `A → B → A` revision drift, a historical success for A cannot tell you what B changed. Never cache rejected Promises. The [revision decision](../../code-examples/src/runtime/durable-runner.ts) in `decideRevisionAction` follows this priority order for a nonempty desired revision.

| Evidence | Action |
|---|---|
| Previous outcome or remote state unknown | `reconcile` |
| Remote absent | `apply` |
| Malformed observed revision | `reconcile` |
| Valid remote revision differs | `apply` |
| Matching, explicitly healthy, and previously successful | `reuse` |
| Other matches, including rejection or missing health | `reconcile` |

## 8.4 Choose a recovery mechanism

| Option | Recovery model | Operational trade-off |
|---|---|---|
| Application ledger and queue | Explicit retries and ownership | Good for simple approvals. You own timers and recovery |
| LangGraph checkpointer | Graph snapshots and interrupts | Needs an external scheduler to replace dead workers |
| Temporal | Replay deterministic workflows, isolate external I/O in retriable activities | Dedicated service and replay discipline. A Python integration supports LangGraph |
| Restate | Journaled steps and keyed Virtual Objects | Exclusive mutations serialize per key, shared reads can proceed concurrently |
| DBOS | Embedded restart recovery backed by PostgreSQL, also SQLite in Python | Shares database I/O capacity |
| Cloudflare Workflows | Managed durable steps and event waits | Edge runtime constraints require separate heavy execution |

A short read-only exchange may need only a user retry. In Temporal, place model calls, network requests, and database writes inside activities with their own deadlines, retries, and heartbeats. The workflow reconstructs decisions from recorded results. Replaying an activity whose outcome was never recorded still requires an idempotent business operation.

For distributed writes, the [PostgreSQL 17 schema](../../code-examples/infra/schema.sql) keys `agent_events` by `(session_id, seq)` and `idempotent_effects` by `(tenant_id, idempotency_key)`. On takeover, atomically increment `agent_checkpoints.lease_epoch`. Require `WHERE session_id = $1 AND lease_epoch = $expected_epoch` on every checkpoint and terminal update. Zero affected rows means stop. A worker that wakes after losing its lease cannot overwrite the successor's result when every writer observes this fence.

> **Engineering note:** A zero-DB object-store control plane can handle workloads on the order of hundreds of concurrent runs when scheduling needs no joins. Business systems may still use databases. Use conditional creation and versioned compare-and-swap (CAS) for one object at a time. Pin `shard = stableHash(runId) % shardCount` and the layout version in each run. Reserve headroom for skew. Back off on a full shard without claiming another. Drain or migrate outstanding claims before changing layouts.

Kubernetes Leases distribute recovery scans. Object CAS detects conflicting updates. Streaming SHA-256 verifies artifact bytes independently of multipart ETags. During rollout, require `required.every(c => advertised.has(c))` against executor health capabilities. Assume legacy limits when declarations are missing. Release incompatible claims and bound reassignment attempts.

## 8.5 Recover the right work

Two open-source designs illustrate the difference in scope. Pi can append session nodes with `id` and `parentId` and project history from the chosen leaf. T3 Code uses a SQLite transactional outbox to commit command receipts, events, projections, and pending work together. Discard `PROCESS_BOUND` streams after a crash. Requeue only idempotent `REPLAY_SAFE` work. Roll back provider memory before restoring a hidden Git checkpoint through an isolated index. With a separate `GIT_INDEX_FILE`, Git can write a tree, create a commit, and update a hidden ref without changing what the developer staged. Lock overlapping workspace paths.

Frame subprocess JSONL strictly on LF, preserving Unicode line separators inside strings. Coalesce high-volume terminal output outside the database, bound slow-client queues, and separate remote discovery from encrypted data transport.

Model steering as thread, run, attempt, and provider turn. Negotiate provider capabilities before routing a correction. Prefer active steering, then queueing, then interrupt and restart. Queue during compaction. If the target finishes before delivery, reroute with the original message identity and deterministic command ID. Wait for observed termination before incrementing the attempt ordinal. Restart can kill nested workers.

> **Engineering note:** Persist the operator and command, charge idempotently, dispatch, confirm delivery, then settle. Refund explicit rejection immediately and uncertain delivery at settlement. Never guess a missing payer. Bound billing recovery time, stop on uncertainty, and recheck cancellation before each charge.

For scheduled jobs, filter idle events before spending tokens, alert on unexpected silence and restrict external messaging authority. Before unattended changes, take an encrypted backup, group related processes for cleanup, and block on missing evidence. HTTP 202 proves acceptance. Execution success still requires an independent routing and health probe before declaring the change live.

---

## Verify Locally & References

- Run conformance check `INV-09` and cloud durability tests (`durable-runner.ts`, `immutable-callback.ts`, `file-lock.ts`): `cd code-examples && npm ci && npm run test:conformance && npm test`
- Inspect the standalone failure repro: [`code-examples/cases/tainted-checkpoint-replay/README.md`](../../code-examples/cases/tainted-checkpoint-replay/README.md)
- Continue to [Chapter 9: Agent Security, Threat Models, and Least Agency](./ch09-security-and-least-agency.md) · Canonical sources: [Appendix B (150 Primary References)](../../appendix/appendix-b-references.md)
