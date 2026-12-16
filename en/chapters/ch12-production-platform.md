# Chapter 12: Native Passthrough Gateways and Cloud Agent Operations

A team rotates each model request across two accounts and leaves cloud workspaces running while pull requests await approval. The gateway looks healthy. Its median response time is low, and every idle machine reports spare CPU. Yet the team pays to rebuild cached prefixes and to keep eighteen machines waiting through a weekend. *(Illustrative scenario.)*

Start with cost per successful task. Include failed attempts, token charges, and sandbox seconds. Repeatedly reading a growing history at full price can produce quadratic input cost over `T` turns. Idle compute accumulates linearly with time. The two bills call for different controls.

## 12.1 Choose a gateway by the work it must do

> **Engineering note:** Stabilize the system prefix and tool order first. Change models at task boundaries, assigning inexpensive searches and summaries to separate workers. Consider batch pricing for offline evaluation. Cap individual budgets, preinstall dependencies, and release compute at turn boundaries.

| Deployment | Candidate | Operating decision |
|---|---|---|
| One provider, 1–5 developers | Official SDK | Direct access and local regression tests often suffice |
| Small team, roughly 10–50 people | Single-node New API, Bifrost, or `yetone/magpie` | Centralize authorized endpoints and per-member limits. Back up configuration and pin the release |
| Multi-tenant cluster | LiteLLM, Bifrost, Portkey, agentgateway, or Agent Router (formerly Envoy AI Gateway) | Share affinity and rate limits across replicas. Budget for tracing and a durable billing ledger |
| Managed service | Cloudflare AI Gateway, OpenRouter, or Amazon Bedrock Gateway | Check native routes, retention, processing regions, and availability. The book's snapshot lists Bedrock Gateway in limited preview |

A small self-hosted proxy can provide virtual `gateway-key` budgets without a separate database. Magpie illustrates the appeal of one Go binary, traffic smoothing, and optional privacy filtering. Test redaction before constructing signed requests. Disable cross-protocol conversion, subscription rotation, and mid-session intent routing for coding workloads. Use authorized API, team, enterprise, or cloud endpoints. An undocumented reseller adds a party that can see source code and alter protocol behavior. Evaluate gateways with representative multi-turn traffic.

## 12.2 Preserve native state across calls

The gateway owns calls. The control plane owns sessions. For protocol data the rule is "observe, never mutate." Parse a side stream for metering. Forward native event frames with their original bytes and order, including unknown fields. Use a narrowly scoped adapter for a documented provider dialect or a known malformed upstream event.

| Native state | What breaks when translation loses it |
|---|---|
| Anthropic `thinking`, `redacted_thinking`, signatures and `signature_delta` | Tool continuation can fail validation when blocks disappear or change order |
| Gemini `thoughtSignature`, even on an empty text Part | Merging Parts can detach a signature from its function call |
| OpenAI Responses `reasoning.encrypted_content` and `previous_response_id` | A different project or deployment may be unable to continue the response |
| `cache_control`, TTL, `anthropic-version` and `anthropic-beta` | Cache savings or requested capabilities can disappear silently |

Preserve opaque blocks within their provider family. At a deliberate family change, discard incompatible state and remap tool call IDs together with their results. The [message contract](../../code-examples/src/core/types.ts) makes that boundary explicit.

```ts
export interface OpaqueReasoningBlock {
  readonly providerFamily: "anthropic" | "openai_responses" | "gemini" | string;
  readonly kind: "thinking" | "redacted_thinking" | "encrypted_reasoning" | "thought_signature";
  readonly opaque: unknown;
  readonly signature?: string;
}
```

### Filter before scoring

In the [twenty-turn example](./ch03-context-and-kv-cache.md), a sticky deployment costs 75,500 units. Alternating between two costs 108,850, about 1.44 times as much. A cold prefix every turn costs 512,500, about 6.8 times as much. Cache affinity is a cost preference. Encrypted continuation can require a specific deployment. Zero data retention (ZDR) and residency requirements constrain the eligible set before either decision.

[StickyAffinityRouter](../../code-examples/src/gateway/model-gateway.ts) filters candidates before consulting a pin or computing highest random weight (HRW), also called rendezvous hashing.

```ts
const eligible = this.deployments.filter(
  (d) =>
    d.healthy &&
    d.protocolFamily === params.protocolFamily &&
    (!params.requireZdr || d.zdrCompliant) &&
    !params.excludeIds?.has(d.id)
);
if (eligible.length === 0) return undefined;
```

With no healthy ZDR candidate, refuse service with 503. Block redirects that could cross this boundary. The example uses session headers with an anonymous fallback. In production, derive requirements from trusted policy, filter model, capabilities and region, and prefer a session ID or cache key, then a stable hash of system, tools and first user message, then tenant identity.

HRW selects the highest hash of affinity key and deployment ID. Align sliding pin lifetime with the actual cache lifetime. A five-minute pin can abandon an hour-long cache early. Partition concurrent subagents into stable buckets when a single slot saturates. After failover, pin the replacement on meaningful output to avoid bouncing back.

### Reject oversized uploads before routing

The [BoundedRequestBody implementation](../../code-examples/src/gateway/bounded-request-body.ts) uses `readBoundedRequestBody` to reject excessive declared lengths and count actual HTTP body bytes chunk by chunk. JavaScript string length and model token count answer different questions. Count encoded attachments and multibyte input. The gateway defaults to 16 MiB. [Cloud guard tests](../../code-examples/tests/cloud-production-guards.test.ts) exercise this boundary over HTTP.

With a 256-byte test limit, 256 bytes pass and 257 produce a local 413 with zero upstream calls. For an oversized chunked upload, pause input, send `Connection: close`, flush the error, then end the socket. An upstream 413 passes through without failover. Retrying unchanged bytes on a backup wastes capacity.

### Treat the first flush as a commitment

![SSE Commit Point and Cloud Agent Three Planes](../../assets/diagrams-en/en-ch12-sse-commit-and-cloud-planes.svg)

[NativeModelGateway](../../code-examples/src/gateway/model-gateway.ts) implements a server-sent events (SSE) proxy for `/v1/messages`. It removes hop-by-hop headers and buffers initial metadata, comments, and pings. HTTP 200 alone says little about completion. An overload can arrive inside the stream.

| State | Observation | Action |
|---|---|---|
| `PRE_COMMIT` | Connection failure, 503, 529, or retryable overload frame | Cancel the attempt and try an eligible replacement within budget |
| `PRE_COMMIT` | `invalid_request_error` | Commit and forward the native error |
| `PRE_COMMIT` | First semantic output or buffer exceeds 64 KiB, including an unfinished frame | Flush and enter `COMMITTED` |
| `COMMITTED` | Stream error or premature end | Forward or emit a structured error. Never silently replay |

Early flushing trades failover latitude for bounded memory. Splicing a second answer into the first can duplicate a tool call. [INV-11](../../code-examples/src/conformance/harness-conformance.ts) covers precommit failover and missing usage. Also test committed failures and cancellation in the [gateway tests](../../code-examples/tests/steering-and-gateway.test.ts).

Disable buffering and compression on the stream. Allow for long reasoning pauses before commitment. After commitment, send keepalive comments about every fifteen seconds between frames. When a write returns false, wait for drain. Propagate a disconnected model caller's abort upstream promptly. Charges may already have accrued.

### Classify failures and settle usage

The sample proxy passes through nonretryable HTTP responses. For a larger deployment, use a separate [error classifier](../../code-examples/src/core/steering-queue.ts) and scheduler to make the following decisions.

Read error codes and messages before retry headers. A 400 or 429 can signal exhausted spend. Disable that allocation until reset. For rate pressure, compare a short wait against a cold route. Isolate invalid key/model combinations on 401, 403, or 404. Treat broad 529 overload at provider scope. Never route around a policy refusal. Separate interactive, subagent, background, and evaluation traffic in decreasing priority.

Reserve before dispatch, meter alongside the stream, settle after completion, and reconcile daily. If successive usage events report 15 and then 42, the total is 42, not 57. Price five-minute and one-hour cache writes separately at 1.25 and 2 times base in this example. Request usage explicitly where supported. Record interrupted streams as `estimated_truncated` and complete streams without valid telemetry as `missing`. Visible text omits billable hidden reasoning.

## 12.3 Separate cloud operations into three planes

| Plane | Durable responsibility |
|---|---|
| Connection | Maintain client streams and resume by `(seq, frameIndex)`. A viewer disconnect leaves a background job running |
| Orchestration | Own admission, event order, leases, checkpoints, approval and recovery |
| Execution | Run tools in disposable sandboxes without holding client connections |

[Chapter 6](./ch06-sandbox-and-isolation.md) separates privileges inside a run. These planes separate service lifetimes. Verify incoming webhooks, deduplicate delivery IDs, enqueue durably, then acknowledge with 202. Execute under the initiator's authority. Bound unattended repairs and return failure evidence to the originating thread.

A shared volume gives neither writer fencing nor atomic checkpoint publication. Prefer an offline dependency store in the image, private temporary disk, and one authoritative source snapshot in object storage. At each turn end, write a Turn-End Checkpoint. Capture uncommitted changes, untracked files, required non-Git artifacts, and native session state. Verify snapshot readability before committing its pointer, format version, and exact `baseSha`. Release compute while waiting. A short warm reuse window still requires checking the image and checkpoint digest.

Recreate terminals and connections, refresh clock readings, reacquire leases, and issue fresh short-lived credentials after cold recovery. For local/cloud handoff, move code through a branch or hidden Git ref, recreate dependencies declaratively, and transfer history through events and checkpoints. Keep secrets local to each authority. Fence the writer with [lease_epoch](./ch08-control-plane-and-durability.md).

Measure time to useful work separately from boot time. Layer a base toolchain image, a periodic repository and dependency snapshot, and a final session fetch. Invalidate on `SnapshotInvalidationKey = hash(BaseImage + Lockfile + SetupScript + EnvVersion)`. Permit early reads only where stale results are acceptable. Block writes until synchronization completes.

### Size and compact a homogeneous pool

The warm pool has a homogeneity invariant. Every unclaimed instance of a template must be interchangeable and tenant-neutral. Kubernetes agent-sandbox expresses the lifecycle as `SandboxTemplate → SandboxWarmPool → SandboxClaim`. Tenant-specific environment or volume templates can defeat warm claims. Inject credentials outside the sandbox. Destroy claimed instances after use. At low volume, a prepared image alone can be cheaper.

For shared workers, feed queued plus running jobs to KEDA. CPU utilization misses workers waiting on I/O. For exclusive claims, use arrival rate and replenishment time.

- `D = max(W_min, ceil(R × L))`
- `H = max(D[t-Δ], ..., D[t])`
- `W = max(W_min, min(W_max, H, C - A - T))`

Here `R` counts successful claims per second, `L` is the refill window, and `H` smooths demand using a recent high-water mark. From planned capacity `C` subtract unreleased reservations `A` and additional occupied pods `T`, deduplicated by UID. When `C - A - T < W_min`, the minimum wins. Enforce a hard limit through admission or clamp capacity last. Watch queue depth and claim latency because saturation suppresses observed arrivals. Scrape individual controller pods via EndpointSlice, check freshness, and avoid summing replicated gauges or turning missing samples into zeros.

> **Engineering note:** Ten idle pods spread over nine nodes can keep all nine billable under `WhenEmpty`. A WarmPool Idle Node Compactor selects only nodes containing system daemons and unclaimed instances. Verify replacement capacity against CPU, memory, temporary disk, pod limits, taints, and affinity. Conditionally cordon and record ownership. Claim and reclaim must compete through a conditional update on one authoritative object. Acquire reclamation rights before deletion. Stop on conflict and undo only your own cordon. Wait for replacements and an empty node before infrastructure removal.

### Survive an unconditional kill

Drain on rollout or Spot warning. Stop admission, finish the active tool if possible, checkpoint, and surrender the lease. Use Spot for replayable work that tolerates losing recent progress. Even a two-minute warning is best effort. Prefer on-demand nodes for long sessions with complex native state. Keep a `startup taint` until isolation checks pass.

Record VM creation intent in an outbox first. Create idempotently with session identity and an absolute deadline that heartbeats cannot extend. A TTL reaper removes orphan machines and flags sessions whose machines vanished. Limit tenant concurrency, VM seconds, and queue depth.

Disconnect the browser, kill the worker, and redeliver the webhook in two acceptance trials.

- After checkpoint commit, recover the complete workspace and native session, verify consistent client state, reject stale writes, and count exactly one external effect.
- Before commit, recover the last committed version, disclose lost in-flight progress, and reconcile issued effects. Zero loss requires continuous logging or synchronous persistence. Measure the latency and cost before promising it.

## 12.4 Release the harness as one unit

The [Claude Code postmortem indexed in Appendix B](../../appendix/appendix-b-references.md) describes changed reasoning effort, premature thinking resets, and a terse-response instruction degrading quality without a model weight change. Version the prompt hash, ordered schemas, skills, model, effort, compaction settings, and image together. Require offline `pass^k` and individual ablations.

Canary new sessions at 1%, 10%, then 100%. Pin active sessions. Store `schemaVersion` and `bundleId`, upgrade older checkpoints on read, and add optional fields before retiring old ones. Expire stalled sessions explicitly. Watch cache hits, stop reasons, median tokens and VM seconds, tool errors, and approval rejections. Roll back the default pointer on regression. Emergency security revocations must override every pin.

---

## Verify Locally & References

- Run conformance check `INV-11` and gateway/413 tests (`model-gateway.ts`, `bounded-request-body.ts`): `cd code-examples && npm ci && npm run test:conformance && npm test`
- Continue to [Chapter 13: The Open Protocol Stack — MCP, A2A, ACP, AG-UI, and A2UI](./ch13-open-protocol-stack.md) · Canonical sources: [Appendix B (148 Primary References)](../../appendix/appendix-b-references.md)
