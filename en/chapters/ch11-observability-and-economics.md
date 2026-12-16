# Chapter 11: Observability, Integer Billing, and Agent Economics

At 9:00 AM on Monday, every traditional microservice dashboard is green: HTTP 200 rate is 99.9%, P99 latency sits comfortably inside SLO. At 10:00 AM, finance drops a cloud invoice in chat—the code-review agent shipped Friday burned an entire month's token budget over the weekend while approving a dozen PRs with missed null-pointer bugs. *(Illustrative scenario.)*

Traditional APM assumes "200 OK + fast latency = healthy." Production agents violate that assumption completely: an agent can return HTTP 200 while spinning through 15 wasted tool retries and invalidating its KV Cache on every turn because someone put a per-second timestamp in the system prompt. Operating agents in production requires fusing two disciplines: **vendor-neutral observability under OpenTelemetry GenAI Semantic Conventions**, and **deterministic agent economics anchored on KV Cache hit rate, Cost per Solved Task, and fail-closed budget guards**.

---

## 11.1 Why Traditional APM Misses Agent Failures

| Dimension | Traditional Microservice | Production AI Agent | APM Blind Spot |
| :--- | :--- | :--- | :--- |
| **Execution path** | Deterministic call graph (A → B → C) | Model-chosen multi-turn loop and branches | Sees one long HTTP call, missing internal retries and tool decisions |
| **Failure modes** | 5xx errors, timeouts, crashes | HTTP 200 doom loops, hallucinations, silent policy drift | Green metrics mask semantic failure (`stopReason: "doom_loop"`) |
| **Resource drivers** | CPU, RAM, DB connections | Uncached input, cache read/write, hidden thinking tokens, tool wait | Treats all tokens alike; cannot explain sudden 5× bill spikes |

Keeping the core loop thin and emitting append-only facts onto a unidirectional `EventBus` ([`events.ts`](../../code-examples/src/core/events.ts)) solves both visibility and control cleanly: `GenAiTelemetryCollector`, `SessionCostTracker`, and `JsonlEventStore` subscribe independently without polluting loop logic. **Security boundary:** disabling content capture on telemetry spans (`captureContent: false`) protects observability backends only—if `JsonlEventStore` subscribes to the same bus, scrub or isolate persisted tool payloads separately.

---

## 11.2 OpenTelemetry GenAI Semantic Conventions

Avoid locking instrumentation to proprietary tracing SDKs. OpenTelemetry GenAI Semantic Conventions (`semantic-conventions-genai`) map every agent run into a three-level, **low-cardinality** trace tree ingestible by any OTLP backend (Jaeger, Langfuse, Arize Phoenix, Datadog):

1. **Root session span (`invoke_agent`, `gen_ai.operation.name = "invoke_agent"`)**: Keeps span names low-cardinality while pushing `sessionId` into `agent.session.id` and recording terminal `agent.stop_reason` on completion. Emits `gen_ai.agent.invocation.root = true` **only on root invocations** (never `false` on nested subagents; development-stability attribute added Dec 2026) so multi-agent rollups never double-count top-level success rates.
2. **Model inference span (`chat <model>`, `gen_ai.operation.name = "chat"`)**: Records `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.cache_write.input_tokens`, `gen_ai.response.finish_reasons` (strictly `string[]`), and the harness turn index `agent.step`. On upstream failures (`model_call_failed`), captures `http.response.status_code`, `error.type`, and `agent.channel` to isolate single-channel `429` or `5xx` outages.
3. **Tool execution span (`execute_tool <name>`, `gen_ai.operation.name = "execute_tool"`)**: Records `gen_ai.tool.name`, `gen_ai.tool.call.id`, and the harness extension `agent.tool.duration_ms` strictly under `agent.*` rather than polluting reserved `gen_ai.*` keys.

Key aggregate histograms pair with traces: `gen_ai.client.token.usage` (token distribution drift) and `gen_ai.client.operation.duration` (full-turn latency—track streaming TTFT separately via `gen_ai.server.time_to_first_token`).

### Privacy by Default and Multi-Session Isolation

OpenTelemetry GenAI intentionally adopts **Privacy by Default**: never attach raw user prompts, model completions, or tool arguments to standard spans unless explicitly opted in inside scrubbed environments. In [`telemetry.ts`](../../code-examples/src/observability/telemetry.ts), `GenAiTelemetryCollector` defaults `captureContent` to `false` and keys active spans by `sessionId`, `${sessionId}::${step}`, and `${sessionId}::${toolCallId}` so concurrent or nested subagents sharing one `EventBus` never overwrite each other's trees.

**Failure boundaries:** (1) enabling `captureContent: true` globally in production leaks PII/secrets and blows up collector memory with giant file payloads; (2) never treat lossy, async-batched trace exports as durable crash-recovery storage—use `JsonlEventStore` or transactional checkpoints ([Chapter 8](./ch08-control-plane-and-durability.md)).

---

## 11.3 Agent Economics: The $O(T^2)$ Trap and Cost per Solved Task

Because LLM inference APIs are stateless, every turn re-sends the system prompt, tool schemas, and all prior turns. With static prefix $S$ and per-turn growth $\Delta$, an uncached, uncompacted $T$-turn session consumes:

$$\text{TotalInput}(T) = \sum_{t=1}^{T} \bigl(S + (t - 1)\Delta\bigr) = T \cdot S + \frac{T(T - 1)}{2}\Delta = O(T^2)$$

Plug in $S = 10{,}000$ and $\Delta = 2{,}000$: 10 turns consume **190,000** input tokens, while 50 turns consume **2,950,000**—**5× the steps produces 15.5× the input volume**. Multi-agent fan-out amplifies this further: Anthropic reported its multi-agent research system consumed roughly **15×** the tokens of an ordinary chat interaction.

### KV Cache Hit Rate: Primary Cost Lever

Prompt Caching does not change asymptotic $O(T^2)$ growth when history grows unbounded, but it shrinks the quadratic coefficient by roughly an order of magnitude (pair it with compaction to cap long sessions). Under Anthropic's caching multipliers (relative to `1.0×` uncached input): cache reads cost **`0.1×` (90% off)**, 5-minute TTL writes cost **`1.25×`** (breaking even on the very first reuse: $+0.90\times - 0.25\times = +0.65\times$), and 1-hour TTL writes cost **`2.0×`** (breaking even after 2 reuses—ideal when HITL approvals or slow builds exceed 5 minutes).

For 1,000,000 cumulative input tokens at `$3.00 / MTok` (input side only, matching [`security-eval-obs-proto.test.ts`](../../code-examples/tests/security-eval-obs-proto.test.ts)):

| Scenario | Uncached Input (`1.0×`) | Cache Read (`0.1×`) | Total Input Cost | Relative Multiple |
| :--- | :--- | :--- | :--- | :--- |
| **Broken cache (0% hit rate)** | 1,000,000 (`$3.00`) | 0 (`$0.00`) | **`$3.00`** | `5.26×` |
| **Healthy prefix cache (90% hit rate)** | 100,000 (`$0.30`) | 900,000 (`$0.27`) | **`$0.57`** | `1.00×` |

Same model, same workload—dropping cache hit rate from 90% to 0% inflates input cost **5.26×**. Protect cache hit rate with three rules: keep static instructions free of per-turn timestamps, sort tool schemas deterministically (`compareCodePoint`), and treat message history as strictly append-only.

![KV Cache Cost Economics and Four-Tier Model Selection](../../assets/diagrams-en/en-ch11-cache-cost-economics.svg)

### Optimize Cost per Solved Task, Not Sticker `$/MTok`

Switching to a model priced 5× cheaper per token frequently *raises* total spend when weaker tool adherence causes 8 extra retry turns or fails 70% of tasks. Size models by **Cost per Solved Task**:

$$\text{Cost per Solved Task} = \frac{\text{Average Run Cost (uncached + cache R/W + thinking + output)}}{\text{Task Pass Rate (}pass@1\text{ or }pass^k\text{)}}$$

Assign workloads across four tiers (architectural practice; calibrate on your own tool evals):

| Tier | Best-Fit Workload | Economic Leverage | Anti-Pattern |
| :--- | :--- | :--- | :--- |
| **Tier 0: Zero-LLM Code** | Schema checks, regex/AST lint, heartbeat change detection | Zero tokens, ms latency, 100% deterministic | Polling an LLM every 5 minutes (`8,640` idle calls/month) to check "any new alerts?" |
| **Tier 1: Lightweight / Economy** | Offline context headers, single-turn extraction, **zero-thinking triage** before allocating heavy sandboxes | High throughput, minimal unit cost | Assigning multi-file refactors or complex tool planning |
| **Tier 2: Balanced Workhorse** | Parallel read-only subagent exploration, routine edits, doc Q&A | Best balance of speed, tool fidelity, and cache hit rate | Cutting corners on adversarial security review or gnarly debugging |
| **Tier 3: Frontier + Tuned `reasoning_effort`** | Top-level planning, cross-file debugging, blind review | Converges in fewer turns; tune `reasoning_effort` per step | Running maximum hidden thinking budget on trivial file lookups |

**Four hidden cost rules:** (1) compare full-session cached spend, not bare input rates; (2) cap hidden thinking tokens (`reasoning_effort` / `max_tokens`) because they bill at expensive output rates (3×–5× input); (3) measure tool-call fidelity on your actual schemas; and (4) **switch model tiers only at session or subagent boundaries**—never hot-swap models mid-session and shatter an active KV Cache ([Chapter 12](./ch12-production-platform.md)).

### Integer Picodollar Ledger and Fail-Closed Budget Guard (`INV-05`)

[`cost-tracker.ts`](../../code-examples/src/observability/cost-tracker.ts) (`SessionCostTracker`) eliminates floating-point drift by accumulating spend in exact `BigInt` **picodollars** (`1e-12 USD`), normalizes Anthropic's uncached-only `input_tokens` into total input (`normalizeAnthropicUsage`), splits 5m (`1.25×`) and 1h (`2.0×`) cache writes, and marks missing, negative, `NaN`, or contradictory TTL usage (`write5m + write1h > declaredTotal`) as `missing`—halting fail-closed before the next model call (see standalone repro [`cases/cache-ttl-underbilling/`](../../code-examples/cases/cache-ttl-underbilling/README.md)):

```ts
// Post-turn fail-closed budget guard from code-examples/src/observability/cost-tracker.ts
asBudgetGuardHook(): HarnessHooks {
  return {
    beforeModelCall: () => {
      if (this.unknownUsageTurns > 0) {
        return {
          stopReason: "budget_exceeded",
          abortReason: `Upstream omitted usage telemetry on ${this.unknownUsageTurns} turn(s); halting fail-closed`,
        };
      }
      if (this.totalCostPicodollars >= this.maxBudgetPicodollars) {
        return { stopReason: "budget_exceeded", abortReason: "Session cost reached budget cap" };
      }
      return {};
    },
  };
}
```

**Scope note:** `asBudgetGuardHook()` is a **post-turn settled guard**—one oversized turn can still overshoot the cap. When hard single-turn caps are mandatory, reserve worst-case `(estimatedInput + max_tokens output)` before sending the request and reconcile against settled usage afterward.

### Multimodal and Cross-Currency Attribution

When agents call image, video, audio, or embedding SDKs directly inside tools, those costs bypass the main loop's `model_responded` stream. Enforce three accounting rules: (1) attach child `generation`/`embedding` spans under the tool span—keep embedding costs even if downstream retrieval fails, and never substitute `0` for unknown usage; (2) attribute pure vision passthrough tools (read/resize image) to the primary LLM call rather than double-billing at the tool layer; (3) store native currency, FX rate, and `priceVersion`, convert before rounding ($\text{USD}_{\text{total}} = \operatorname{round}_p(\sum_i \text{amount}_i \times \text{rate}_i)$), and keep **provider cost, customer billing, and task call quotas** strictly separate.

---

## 11.4 Production SLOs and Four Real-World Postmortem Patterns

Monitor five signals beyond HTTP 200: **non-normal stop rate** (`doom_loop` / `max_steps` / `budget_exceeded`), **KV Cache hit ratio** (split first-turn cold write vs subsequent reads, tracking P75/P80/P95 instead of flat averages), **effective cost per solved task** (tokens + idle VM seconds), **model vs tool duration ratio**, and **policy-block spikes**.

> **Field note (Keith): triage queues and 429s before touching the prompt.** When failure rates or costs spike, **check queues, single-channel `429` rate limits, and routing fallbacks first—touch the global system prompt last.** Replace 5-minute idle polling heartbeats (8,640 idle calls a month) with deterministic zero-token pre-filters and event-driven fresh sessions that stay silent when healthy.

Four anonymized cloud incident patterns worth encoding straight into CI regression tests:

| Production Symptom | Broken Assumption | Fix & Enforced Invariant | Reference Module |
| :--- | :--- | :--- | :--- |
| **Repeated HTTP 413 loops on multi-image inputs** | "Context token count has room, so retrying after text compaction will fix 413" | Enforce wire-byte limits before upstream routing; classify HTTP `413` as `payload_too_large` (zero retries, zero failover); downscale media offline first | [`bounded-request-body.ts`](../../code-examples/src/gateway/bounded-request-body.ts) |
| **Silent stream stall; 3 status polls time out** | "Missing completion event means failed—or a single child tool receipt means succeeded" | Query live terminal status; if needed, confirm old worker termination before reading persisted native terminal state and running artifact verification | [`durable-runner.ts`](../../code-examples/src/runtime/durable-runner.ts) |
| **`A → B (failed) → A` rollback reports false ready** | "A historical cached receipt for revision A proves remote is healthy on A now" | Never cache rejected Promises; separate historical success from current remote revision via `reuse / apply / reconcile` | [`durable-runner.ts`](../../code-examples/src/runtime/durable-runner.ts) (`decideRevisionAction`) |
| **Proxy leaks diagnostic text as normal assistant stream** | "HTTP 200 + assistant text deltas mean valid model output" | Use incremental UTF-8 + SSE event parsing at the ingress to detect known diagnostic prefix templates; fail closed without advancing checkpoints | [Chapter 12](./ch12-production-platform.md) |

---

## Verify Locally & References

- Experiment with $O(T^2)$ vs Prefix Caching and 3-profile Cost per Solved Task live: [Cache Costs & Model Selection Lab (`/en/labs/#cost`)](https://xiaoxiath.github.io/ai-agent-engineering/en/labs/#cost)
- Inspect the TTL underbilling repro: [`code-examples/cases/cache-ttl-underbilling/README.md`](../../code-examples/cases/cache-ttl-underbilling/README.md)
- Run conformance check `INV-05`: `cd code-examples && npm ci && npm run test:conformance`
- Continue to [Chapter 12: Native Passthrough Gateways and Cloud Agent Operations](./ch12-production-platform.md) · Canonical sources: [Appendix B (148 Primary References)](../../appendix/appendix-b-references.md)
