# Chapter 3: Context Engineering, KV Cache Stability, and Compaction

Two weeks after launch, a coding agent's team runs into two walls. Token spend is growing an order of magnitude faster than forecast, and time-to-first-token in the back half of long tasks has stretched past ten seconds. And around turn 15 the model starts forgetting: it edits a file path it confirmed at turn 4, and re-breaks a test it just fixed. *(Illustrative scenario.)*

The cause is two well-meaning lines. One prepends `Current time: ${new Date().toISOString()}` to the system prompt. The other keeps hundreds of lines of test logs and file contents in the message array forever. The first breaks the KV cache prefix on every turn. The second buries the model's attention in stale noise.

This chapter's thesis: **context is not a storage pool that improves with size. It is scarce working memory that rots. In a multi-turn loop, KV cache prefix hit rate is the biggest single lever on cost and latency.**

## 3.1 Why Filling the Window Makes Models Worse

Operating systems do not load 100 GB of logs into L1 cache. In an agent, the context window plays the role of working memory, not disk. MemGPT (2023) borrowed virtual-memory paging for the same reason: the main context is small and expensive, so history must be paged in and out.

Two empirical results undercut "just use a million-token window":

1. **Lost in the Middle** (Liu et al., 2023). Accuracy is highest for information at the beginning and end of the context and drops sharply for facts in the middle: a U-shaped curve. *Engineering inference:* in agent trajectories, static rules sit at the top and the latest error at the bottom, while constraints discovered mid-task get pushed into the forgetful middle by a steady stream of tool output.
2. **Context Rot** (Chroma Research, 2025). Across 18 frontier models, retrieval and reasoning degrade unevenly as irrelevant text and near-duplicate distractors accumulate, well before the nominal window is full.

That is why the discipline moved from prompt engineering to **context engineering**.

| Dimension | Prompt engineering | Context engineering |
|---|---|---|
| Object | Wording of one static instruction | Every token in the dynamic window across turns |
| Core tension | Saying one thing clearly | Keeping signal-to-noise high under a finite attention and cost budget |
| Sources | Hand-written system prompt | Instructions, tool schemas, trajectory, tool output, retrieval |
| Typical failure | Format drift, misreading | Mid-task forgetting, repeated mistakes, latency spikes, runaway bills |

Anthropic describes context as a finite attention budget with diminishing returns: at each step, find the **smallest set of high-signal tokens**.

## 3.2 KV Cache First: The Economic Law of Multi-Turn Agents

Context rot decides whether the agent gets the answer right. Prefix hit rate decides whether you can afford it and whether it responds quickly. Manus calls KV cache hit rate the single most important production metric.

During prefill, the model computes key/value states for every input token. In a loop that sends `A`, then `A+B`, then `A+B+C`, uncached input grows as O(N^2). **Prompt caching reuses stored KV states when the leading prefix of a request matches a recent request exactly** (subject to minimum-token thresholds, breakpoint placement, and TTL), so only the new tail needs prefill.

- **Anthropic** checks prefixes in the fixed hierarchy `tools → system → messages`. Cache reads cost **0.1x** base input. Writes cost **1.25x** (5-minute TTL) or **2x** (1-hour TTL). With a valid breakpoint at `tools`, changing `system` keeps the tools cache, but changing `tools` invalidates everything after it.
- **OpenAI** caches raw serialized prefixes automatically above a minimum length (for example 1,024 tokens). Put static content first and volatile content last.

**A worked example** (purely theoretical, using Anthropic multipliers): a 20-turn task with a 10,000-token static prefix, 1,000 new tokens per turn, correct breakpoints every turn, and all turns within a 5-minute TTL. Input only.

- Raw cumulative input: turn `k` sends `10,000 + 1,000k`, for **410,000** tokens in total.
- **A. Prefix broken every turn** (timestamp at the top, cold upstream each time): **410,000** units uncached, or **512,500** if every turn pays a 1.25x write (about 6.8x the sticky case).
- **B. Two-pool round-robin within TTL** (a relay alternating between two cache domains): writes 59,000, reads 351,000, giving `59,000 × 1.25 + 351,000 × 0.1 =` **108,850** (44% more than sticky).
- **C. Stable prefix + sticky routing + append-only history:** writes 30,000, reads 380,000, giving `37,500 + 38,000 =` **75,500**. That is 81.6% below no caching.

> **Heuristic (TTL choice):** use the 5-minute TTL for tight automated loops, since each hit refreshes it. Pay the 2x premium for 1-hour writes only when sessions include human approval waits or long user think time and the prefix is large.

### Four common prefix breakers

Matching is exact. One changed character or reordered key invalidates everything after it.

| Breaker | Typical mistake | Fix |
|---|---|---|
| 1. Volatile fields in the static prefix | Timestamps, random `requestId`, live user state in the system prompt | Keep the prefix static; move time or turn info to the end of the latest `user`/`tool` message |
| 2. Reordered or mutated tools | Serializing tools from unordered maps; hot-plugging tools mid-run | Sort once by code point; use deferred discovery or state masks for large catalogs ([Chapter 4](./ch04-tools-aci-and-skills.md)) |
| 3. Editing history in place | Rewriting earlier `assistant`/`tool` messages, reordering JSON keys | Strict append-only, deterministic serialization; rewrite only at batch compaction points |
| 4. Volatile retrieval above static content | Prepending RAG results to the system prompt | Static first, volatile last; place retrieval at the tail |

![KV Cache Stable Prefix Layout and Two-Tier Compaction](../../assets/diagrams-en/en-ch03-kv-cache-prefix-layout.svg)

### Turning prefix stability into an invariant: `PrefixStabilityGuard`

"Don't put timestamps in the system prompt" stops working the first time someone adds middleware. [context-manager.ts](../../code-examples/src/context/context-manager.ts) turns prefix stability into a testable invariant:

- **`buildStablePrefix`** concatenates base instructions, the `AGENTS.md` contract, and the skill index in a fixed order, sorts tools with `compareCodePoint`, and computes a SHA-256 `prefixHash` over `systemPrompt` and `sortedTools` joined by `"\0"`. Tool registration order and host locale have no effect on the output.
- **`PrefixStabilityGuard`** records the hash each turn and returns `cacheStable: false` with an incremented `invalidations` count on drift. This is conformance invariant `INV-03`.

```ts
export class PrefixStabilityGuard {
  private lastHash: string | null = null;
  private invalidationCount = 0;

  record(prefixHash: string): { readonly cacheStable: boolean; readonly invalidations: number } {
    if (this.lastHash === null) { this.lastHash = prefixHash; return { cacheStable: true, invalidations: 0 }; }
    if (this.lastHash !== prefixHash) {
      this.invalidationCount++;
      this.lastHash = prefixHash;
      return { cacheStable: false, invalidations: this.invalidationCount };
    }
    return { cacheStable: true, invalidations: this.invalidationCount };
  }
}
```

Two caveats. First, **a locally stable hash does not prove a server-side hit.** Thresholds, breakpoints, TTLs, and routing all matter. A relay that sends turn 1 to account A and turn 2 to account B gets zero hits on byte-identical prefixes ([Chapter 12](./ch12-production-platform.md)). The only ground truth is the provider's `cacheReadTokens`. And remember that Anthropic's raw `input_tokens` excludes cache reads and writes, while this book's `TokenUsage.inputTokens` is the normalized total, so adapters must sum all three.

Second, **budget conservatively for CJK text.** `estimateTokens` counts CJK characters and full-width punctuation at about 1 token each, Latin text and code at about 3.5 characters per token, and adds 6 tokens of per-message overhead (`estimateMessagesTokens`). Dividing CJK text by 3.5 badly underestimates it. This is a free local heuristic. Production budgets must also include system prompt and tool schema size and the `maxTokens` output reservation, or use a server-side counter such as Anthropic's `count_tokens`.

> **Field note (Keith): three startup files, about 3.5K tokens.** My zero-framework local assistant got worse in its second week because I preloaded everything, and it started reasoning from rejected plans and stale to-dos. The fix was three tiers (see the [template](../../code-examples/templates/local-first-assistant/AGENTS.md)). The startup tier is exactly three files: `AGENTS.md`, `NOW.md`, and `knowledge/profile.md`, kept under about 3.5K tokens. The on-demand tier, `memory/`, is read only when a topic comes up. The never-preloaded tier, `daily/`, is searched with `grep`. Startup got small and stable, prefix hits became the norm, and mid-context confusion went away.

## 3.3 Two-Tier Compaction and Offloading

Even with a stable prefix, append-only history eventually grows into the rot zone. Do not start by having the model rewrite all history. That costs an extra inference call and loses exact paths, line numbers, and error codes. Use the cheap, reversible step first and the lossy one only when needed.

**Tier 1: reversible micro-compaction.** In most coding and ops trajectories the bulk is old tool output, not the model's reasoning. Keep a recent tail (6 messages by default, aligned to a turn boundary) untouched, and trim long `tool` messages outside it to the tool name, the original length, and a short preview. If the raw output was offloaded to disk (`ToolResult.offloadedPath`, propagated to `Message.offloadedPath` by the loop), the trimmed message keeps `offloaded=<path>`, so the step is lossless and the model can re-read the file. Otherwise it is marked `lossy=true`.

**Tier 2: structured handoff summary.** If Tier 1 does not get below the low-water mark, fold everything before the tail into a structured handoff (objectives, recent failures, offloaded pointers, completed actions) and keep the tail verbatim, like an on-call shift handoff.

[compactor.ts](../../code-examples/src/context/compactor.ts) takes `CompactionOptions` (`maxContextTokens` high-water mark, `targetTokens` low-water mark defaulting to 70%, `keepRecentMessages` defaulting to 6, `prunedToolPreviewChars` defaulting to 160) and returns `CompactionOutcome` with `compacted`, `overBudget`, `strategy` (`"none"`, `"tier1_tool_pruning"`, `"tier2_structured_summary"`), and before/after token counts. Five decisions matter:

1. **Hysteresis with an explicit escape hatch.** Compaction triggers only above the high-water mark, and Tier 1 must reach the low-water mark or Tier 2 runs. If the active tool-call group cannot be split, or the tail alone is still over the limit, `overBudget: true` is returned so a `beforeModelCall` hook can truncate, alert, or abort. Nothing is silently sent over the limit.
2. **Tool-call pairing preserved.** `alignSplitIndex` walks the split point backward so the kept tail never starts with an orphan `role: "tool"` message, which would trigger HTTP 400. If even index 0 belongs to the active group, Tier 2 refuses to split and returns `compacted: false`, `strategy: "none"`, `overBudget: true`.
3. **Reversible pointers, honest loss labels.** `offloaded=<path>` versus `lossy=true`.
4. **Monotonic taint.** Folding untrusted web content and `read_secrets` output into a summary labeled `provenance: "system"` would launder the lethal trifecta, and an attacker could force that just by making the conversation long. So if any folded message is `untrusted_external`, the summary inherits `untrusted_external`, and `taintedPrivateData` and `compactedToolNames` are merged upward across every compaction ([Chapter 9](./ch09-security-and-least-agency.md)).
5. **Structured multi-round merging.** Summaries carry `compactionSummary: CompactionHandoffState`, so a second Tier-2 pass merges the previous `objectives`, `recentFailures` (up to 8), deduplicated `offloadedPointers` (up to 12), and `completedActions` (latest 12) instead of truncating a summary of a summary. Deterministic summaries still lose exact arguments and diffs. For long coding tasks whose state lives in files and tests, an outer clean-context loop is often better than repeated Tier-2 passes.

```ts
function alignSplitIndex(messages: readonly Message[], desiredSplit: number): number {
  let idx = Math.max(0, Math.min(desiredSplit, messages.length));
  while (idx > 0 && messages[idx]?.role === "tool") idx--;
  return idx;
}
```

On configurability: the *Freehand* preprint (author-reported) found that forcing auto-compaction at a 90% threshold left frontier-model scores roughly flat while raising cost by about **7%–19%**. Mount compaction on `beforeModelCall`, make thresholds configurable per model, and give strong models a token meter and a notes file. Provider-native compaction (for example an encrypted `/responses/compact` payload) preserves more fidelity, but it ties you to one vendor and is hard to audit. Cross-model platforms usually treat client-side structured compaction as the baseline.

### The compaction vs. cache tension

Section 3.2 said never to rewrite history, and both tiers rewrite it. Every compaction breaks the cache after the rewrite point (the static instructions and tools survive). So **never use a per-turn sliding window**, which pays 1.25x writes and prefill on every step. Use **batch compaction with hysteresis** (a heuristic): trigger at a high-water mark of, say, 75%–85% of the safe working budget, drop to a low-water mark (70% of high by default, or 40%–50% of budget for very long tasks), and stay strictly append-only in between.

## 3.4 Failure Boundaries

1. **Scrubbing failures from summaries.** A model that cannot see its failed attempts repeats them. Keep concise error signatures.
2. **Long TTLs for one- or two-turn requests.** Cache writes carry a premium, and the payoff comes from repeated reuse.
3. **Noisy exploration in the main thread.** Delegate read-only search to isolated subagents and return only conclusions ([Chapter 7](./ch07-multi-agent-and-worktrees.md)).
4. **Confusing working context with long-term memory.** Cross-session facts belong in a persistent memory and retrieval layer ([Chapter 5](./ch05-memory-and-filesystem.md)).
5. **Letting stale patches accumulate in the static prefix (what this book calls prompt decay).** Stability is not append-only hoarding. Anthropic's Dec 2026 playbook (Appendix B) details why legacy lines belong on the chopping block: hand-written folder trees go stale while the model reads code directly, `"Think hard"` is superseded by effort levels, all-caps `IMPORTANT`/`MUST` rules get applied too widely, micro-SOPs and months-old model workarounds stop paying off on newer models, and linters/hooks enforce formatting reliably. From a context-budget perspective (*engineering inference*), stale lines permanently tax every turn's attention budget. Keep only facts undiscoverable from code plus exact test commands, and audit instructions whenever the model changes (e.g., `/doctor prompt-audit`).

> **2026 ecosystem snapshot.** Enduring: high signal-to-noise, static-first/volatile-last layout, prompt-decay pruning on model upgrades, code-point tool ordering, append-only history with hysteresis compaction, reversible offloading, pairing alignment, and monotonic taint. Time-bound: cache multipliers, the `tools → system → messages` hierarchy, the 1,024-token threshold, Claude Code's `/doctor prompt-audit`, and 200K–1M windows. See [Appendix B](../../appendix/appendix-b-references.md).

## Exercises

1. In [core-and-context.test.ts](../../code-examples/tests/core-and-context.test.ts), shuffle `tools` for three turns and assert `cacheStable === true`. Then inject a timestamp into `projectContract` and assert `cacheStable === false` with `invalidations === 1`.
2. Build two long historical tool outputs, one with `offloadedPath` and one without. Trigger `"tier1_tool_pruning"` and assert `offloaded=` and `lossy=true`. Assert that `estimateTokens` on 200 CJK characters plus 70 ASCII characters equals `220`.
3. Run two Tier-2 passes and assert that `untrusted_external`, `"read_secrets"` in `compactedToolNames`, the first-pass failures, and the pointers all survive and that the tail never starts with an orphan tool message. Then build an unsplittable history and assert `overBudget === true`.

Related: [Appendix A](../appendix/appendix-a-reference-harness.md), [Appendix C](../appendix/appendix-c-production-checklist.md).
