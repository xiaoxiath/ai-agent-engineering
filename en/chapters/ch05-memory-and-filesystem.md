# Chapter 5: Memory, File-First Architecture, and ACL Hybrid Retrieval

During its first week in production, an engineering operations agent backed by an "automatic vector memory store" suffered two classic failures. First, when an on-call engineer asked it to trace error code `E_OAUTH_ISS_MISMATCH`, semantic search returned general OAuth design docs and missed the middleware file defining that exact constant. Second, a three-day-old ticket stating "freeze releases this week" had already been lifted, yet the memory store kept retrieving the undated snippet and blocking deploys—and worse, a scraped external web page injected a malicious instruction into long-term memory that reloaded into every subsequent session. *(Illustrative scenario.)*

Both incidents stem from the same 2024 habit: chunking every artifact into embeddings and dumping them into a single vector database. Production harnesses converge on **tiering memory by data shape**: use the filesystem, exact search (`grep`/`rg`), and human-auditable text files as the default foundation for code, task state, and preferences; upgrade to **Contextual Hybrid Retrieval (BM25 + Dense Vectors + RRF/Rerank)** with strict document-level ACL pre-filtering for large cross-document corpora; and adopt temporal or incremental memory engines only when multi-session state evolution demands them.

---

## 5.1 Why Pure Vector RAG Fails Agent Workloads

Treating semantic vector search as an agent's sole memory substrate breaks down in four predictable ways:

1. **Exact-symbol blindness.** Dense embeddings map paraphrases well ("return policy" ↔ "refund rules"), but blur discrete identifiers: error codes (`40P01`), config keys, port numbers, version tags, and function names.
2. **Context-destroying fixed chunks.** When section 14 states "timeout raised to 30 seconds" while the preceding chunk carries the heading "Applies only to offline batch exports," an isolated chunk vector actively misleads an online incident triage agent.
3. **Opaque, un-auditable state.** When a naive vector store lacks a human-readable source of truth with provenance metadata, engineers cannot open a file, diff what the agent learned, or revert a bad preference via Git.
4. **Attention decay and silent staleness.** Stuffing loosely related chunks into context triggers U-shaped *Lost in the Middle* degradation (Liu et al., 2023) and *Context Rot* well below nominal context limits (Chroma Research, 2025). Without validity windows, yesterday's temporary constraint stays indistinguishable from today's policy.

**Failure boundary:** Whenever retrieval depends on exact literal tokens, auditable revision history, or strict effective dates, pure semantic vector search is the wrong tool.

---

## 5.2 The File-First Paradigm: Disk as External Agent Memory

Treat the LLM context window as scarce **L1 RAM** and the filesystem—directories, plain text, and `grep`/`rg`—as unbounded, bidirectional **external storage**. Both Manus (July 2025) and Anthropic (*Effective Context Engineering for AI Agents*, 2025) converge on this architecture: write bulky command outputs, web scrapes, and working plans to disk, keep only file paths and concise summaries in working context (enabling lossless recovery while preserving KV Cache prefix stability), and load details just-in-time.

Most coding and operational agents only need three file categories on disk:
1. **Scratchpad / Plan files**: Track current stage, eliminated hypotheses, and pending checks across long runs or compaction boundaries.
2. **Offloaded large outputs**: Persist multi-kilobyte build logs, SQL dumps, or API payloads on disk and feed bounded previews + paths back to the model.
3. **Auditable long-term memory (Markdown / JSONL)**: Human-readable, diffable records of durable decisions and user preferences.

> **Field note (Keith): local-first personal assistant discipline (zero framework code).** A reliable local-first assistant needs zero custom framework code—just a private Git-initialized folder with clear Markdown conventions (see the runnable template at [`code-examples/templates/local-first-assistant/AGENTS.md`](../../code-examples/templates/local-first-assistant/AGENTS.md)). Four operational rules separate durable utility from clutter:
>
> 1. **Store judgments, never live streams or derived countdowns.** Fetch calendars, tickets, and emails on demand via read-only tools. Never write "3 days until deadline" (stale by tomorrow); record raw dates, preferences, and decision rationales.
> 2. **Tag facts `[explicit·YYYY-MM]` vs `[inferred·YYYY-MM]`.** Separate user-stated preferences from model guesses so bad inferences are trivial to spot and prune during review.
> 3. **Isolate sensitive files and forbid public `git remote` bindings.** Keep private notes in dedicated restricted files that never propagate to unrelated subagents or external notifications, and never store plaintext API keys on disk.
> 4. **Append one-line corrections to `AGENTS.md` and bridge tools via `@AGENTS.md`.** Whenever an agent repeats a mistake, condense the fix into one rule at the end of `AGENTS.md` rather than building heavyweight orchestration hooks; link other agent entry files (`CLAUDE.md`) with a single `@AGENTS.md` reference.

Two emerging file-first extensions target distinct gaps: **ingest-time compiled wikis** (maintaining cross-linked Markdown topic pages on ingest—trading extra ingest tokens and requiring cascade invalidation when sources change) and **versioned task-graph stores** (such as `Beads`, backed by versioned SQL via Dolt to persist multi-day dependency graphs across fresh sessions).

**Failure boundary:** Filesystem + `grep` breaks down across tens of thousands of heterogeneous enterprise documents (PDFs, tickets, policies) with heavy vocabulary mismatch, or under high-concurrency multi-tenant queries where scanning shared disks violates latency and isolation requirements.

---

## 5.3 Three Long-Term Memory Architectures

When agents serve users or business entities across weeks and dozens of independent sessions, three established patterns address long-horizon memory:

| Architecture | Mental Model | Representative Work | Best Fit | Engineering Cost & Failure Boundary |
| :--- | :--- | :--- | :--- | :--- |
| **OS Virtual Memory Paging** | Context = RAM; archive DB = disk | MemGPT / Letta (2023) | Single agent actively paging facts in/out past window limits | Spends extra tool-call turns managing memory; lacks native temporal conflict resolution |
| **Temporal Knowledge Graph** | Bi-temporal ledger (`valid_from`, `valid_until`, `ingested_at`) | Zep / Graphiti (2025) | Evolving facts ("last month cost-first, today speed-first") and historical audit | High entity-extraction and graph-ops overhead; overkill for small static preferences |
| **Incremental Memory Layer** | Async extraction & deduplication pipeline | Mem0 (2025) | High-concurrency multi-session personalization and context denoising | Background LLM extraction can misread sarcasm or preconditions; never replaces authoritative OLTP databases |

---

## 5.4 Memory Hygiene and Write Gates (OWASP ASI06)

The *OWASP Top 10 for Agentic Applications for 2026* designates **ASI06 (Memory and Context Poisoning)** as a top-tier risk. Ordinary indirect prompt injection vanishes when a session closes; allowing an agent to summarize an untrusted web page or ticket into durable memory turns a one-shot injection into **cross-session persistence**. Combined with Simon Willison's **Lethal Trifecta** (private data + untrusted external content + outbound communication, [Chapter 9](./ch09-security-and-least-agency.md)), poisoned memory becomes a dormant exfiltration trigger that fires days later inside an otherwise trusted session.

[`memory-store.ts`](../../code-examples/src/memory/memory-store.ts) enforces three deterministic write-hygiene invariants:

1. **Provenance + host-level session taint (`validateMemoryWrite`)**: Relying solely on a caller-supplied `record.source` fails if an injected model launders external text as a normal preference. The host tracks `sessionHasUntrustedInput` across the session; if either `record.source === "untrusted_external"` **or** `writeCtx.sessionHasUntrustedInput` is true, durable memory writes are blocked deterministically.
2. **Fail-closed temporal validity (`validUntil`)**: Unparseable timestamps (`Number.isNaN(Date.parse(...))`) are rejected on write and dropped on read (`loadActive`), ensuring malformed expiry dates never become immortal records.
3. **Atomic append and fail-loud reads (`MarkdownMemoryStore`)**: Uses `fs.appendFile` to eliminate single-process read-modify-write lost updates, throws on corrupted JSONL lines (returning `[]` only on `ENOENT`), and renders human-auditable Markdown via `exportMarkdown()`.

```ts
// Structural fail-closed write gate from code-examples/src/memory/memory-store.ts
if (record.source === "untrusted_external" || writeCtx.sessionHasUntrustedInput) {
  return {
    accepted: false,
    reason: "Blocked writing untrusted or tainted-session content into durable memory.",
  };
}
if (record.validUntil !== undefined && Number.isNaN(Date.parse(record.validUntil))) {
  return {
    accepted: false,
    reason: `Blocked memory write with unparseable validUntil timestamp "${record.validUntil}".`,
  };
}
```

**Scope boundary:** Regex heuristic checks for obvious override phrases are only a low-coverage secondary filter—structural defense comes from provenance and host session taint. For multi-process or multi-host shared memory, upgrade `fs.appendFile` to transactional SQLite WAL or PostgreSQL.

### Unified Data Lifecycle and Cascade Invalidation

Memory hygiene does not end at write time. When a user retracts a wrong preference or invokes a privacy deletion request, deleting only the source row leaves stale shadows inside vector indexes, compiled wikis, and active compacted sessions. A production lifecycle enforces four steps: (1) distinguish business superseding (close old record, append new version) from compliance deletion (hard delete); (2) tag every derived chunk, context header, and summary with `sourceRecordIds` for asynchronous cascade invalidation; (3) refresh memory injections at `beforeModelCall` against live versions; and (4) enforce default retention TTLs with periodic sweeping.

---

## 5.5 Contextual Hybrid Retrieval, RRF, and Document-Level ACL Pre-Filtering

For thousands of enterprise docs, support tickets, and policy contracts with real vocabulary mismatch, Anthropic's **Contextual Retrieval** (2024) sets the production baseline: prepend a short document-level context header to every chunk before indexing, retrieve via **Contextual BM25 + Contextual Embeddings**, fuse rankings with **Reciprocal Rank Fusion (RRF)**, and optionally apply a cross-encoder reranker. In Anthropic's Top-20 benchmark, pure dense retrieval had a **5.7%** failure rate; Contextual Embeddings + Contextual BM25 cut failures to **2.9%** (-49% relative); adding reranking brought failures down to **1.9%** (-67% relative to the 5.7% baseline).

RRF avoids brittle weight tuning between unbounded BM25 scores and `[-1, 1]` cosine similarities by combining only rank positions ($k = 60$, Cormack et al., SIGIR 2009):

$$\text{RRF}(d) = \sum_{r \in \{\text{BM25}, \text{Vector}\}} \frac{1}{k + \text{rank}_r(d)}$$

**Two implementation bugs silently wreck RRF in production:**

1. **Ghost lexical ranks from zero-score BM25 hits.** If you feed zero-match BM25 entries into RRF by array index, documents matching zero query terms still collect `1 / (60 + rank)` lexical credit and outrank an exact error-code hit. Filter both lexical and dense lists to strictly positive finite scores (`score > 0`) with deterministic tie-breaking before fusing.
2. **ACL Post-Filtering: Top-K Starvation and BM25 IDF Distortion (`INV-04`).** Never retrieve an unconstrained Top-K and filter permissions afterward—and never rely on system prompts to tell the model "do not reveal unauthorized snippets." Post-filtering fails in two ways simultaneously: five unauthorized documents can fill the entire Top-5 window and leave an authorized engineer with **zero results** (starvation), while computing BM25 IDF across the full corpus lets restricted documents distort term statistics (`N=6` instead of `N=1`).

![Document-Level ACL Pre-Filtering, BM25 IDF Isolation, and Hybrid RRF](../../assets/diagrams-en/en-ch05-acl-prefilter-rrf.svg)

[`hybrid-search.ts`](../../code-examples/src/memory/hybrid-search.ts) implements single-pass fail-closed ACL pre-filtering (`filterAuthorizedDocs`) *before* BM25 and cosine scoring, isolating BM25 corpus statistics `N` to the authorized subset and blocking anonymous callers from all ACL-protected documents:

```ts
// Core positive-filtered RRF fusion after single-pass ACL pre-filtering
// (code-examples/src/memory/hybrid-search.ts)
const fused = new Map<string, { score: number; text: string }>();
const addList = (list: readonly SearchHit[]) => {
  list.forEach((hit, idx) => {
    const prev = fused.get(hit.id);
    const contrib = 1 / (rrfK + idx + 1);
    fused.set(hit.id, { score: (prev?.score ?? 0) + contrib, text: hit.text });
  });
};
addList(lexical);
addList(dense);
```

### Four Enterprise ACL Rules Beyond Single-Corpus Pre-Filtering

1. **Enforce pre-filtering before ranking and IDF calculation** (`tenant_id` / `allowedPrincipals`), verified by [`cases/acl-double-filter/`](../../code-examples/cases/acl-double-filter/README.md) and `INV-04`.
2. **Pair ReBAC live checks with iterative backfill.** If users belong to thousands of groups, avoid exploding query predicates; use inverted membership indexes or coarse tenant pre-filtering followed by millisecond batch verification against a ReBAC engine (Zanzibar / OpenFGA)—and paginate/over-fetch until Top-K authorized hits are filled.
3. **Propagate ACLs to derived artifacts.** Context headers and extracted memories inherit their source document's ACL and cascade-revoke on permission tightening.
4. **Never copy ultra-sensitive corpora into wide-access indexes.** For finance, legal, or HR systems, execute runtime **On-Behalf-Of (OBO)** delegated search calls using the caller's audience-bound OAuth 2.1 token so source-system ACLs remain authoritative.

---

## 5.6 Tiered Selection Matrix

Start every new system at **Tier L1**; promote to **L2** or **L3** only when failing evaluation cases prove the lower tier is insufficient:

| Tier | Best-Fit Data | Exact Symbols | Cross-Term Semantics | Operational Overhead | Upgrade Trigger |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **L1: Filesystem + `grep`/`rg` + Markdown/JSONL** | Codebases, `AGENTS.md`, scratchpads, tool logs, personal notes | Excellent | Weak | Minimal; Git-auditable | Tens of thousands of unstructured docs, vocabulary mismatch, or multi-tenant concurrency |
| **L2: Contextual Hybrid Search (BM25 + Dense + RRF)** | Enterprise wikis, tickets, contracts, policy FAQs | Strong (BM25) | Strong (Dense + Rerank) | Moderate (chunking + ACL sync) | Evolving cross-session entity conflicts over months |
| **L3: Temporal / Incremental Memory Engine** | Long-running customer support, relationship-heavy assistants | Index-dependent | Strong | High (extraction QA + expiry) | Never use as primary store for strict OLTP records |

---

## Verify Locally & References

- Toggle ACL pre-filter vs post-filter live in your browser (zero backend): [Hybrid Search & Document Permissions Lab (`/en/labs/#acl`)](https://xiaoxiath.github.io/ai-agent-engineering/en/labs/#acl)
- Inspect the standalone failure repro: [`code-examples/cases/acl-double-filter/README.md`](../../code-examples/cases/acl-double-filter/README.md)
- Run conformance check `INV-04`: `cd code-examples && npm ci && npm run test:conformance`
- Continue to [Chapter 6: Sandbox, Execution-Domain Isolation, and Credential Egress](./ch06-sandbox-and-isolation.md) · Canonical sources: [Appendix B (148 Primary References)](../../appendix/appendix-b-references.md)
