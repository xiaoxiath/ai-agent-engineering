# Chapter 4: Tools, ACI, Code Mode, and Agent Skills

A SaaS engineering team once spent a weekend wiring an internal operations agent by auto-generating 180 function-calling schemas straight from their OpenAPI spec. On Monday morning, the system collapsed under three simultaneous failures: the static tool list consumed a massive share of the context window before the user typed a word, the model repeatedly guessed wrong among overlapping endpoints (`get_user`, `fetch_user_profile`, `list_account_members`), and a single bad relative path returned a bare `500 Internal Server Error` that trapped the loop in blind retries. *(Illustrative scenario.)*

The model was not the culprit. The team handed an API designed for deterministic callers directly to a probabilistic reasoning engine. **Tools are not thin JSON wrappers around REST endpoints; they are an Agent-Computer Interface (ACI).** At scale, production harnesses combine four practices: narrow Poka-Yoke tool contracts, deferred discovery, programmatic tool calling (Code Mode / PTC), and progressive disclosure through `SKILL.md` and `AGENTS.md`.

---

## 4.1 From REST API to ACI: Designing Contracts for Probabilistic Callers

Humans operate software through an HCI; backend services speak REST or gRPC; language models operate software through an **Agent-Computer Interface (ACI)**.

Yang et al. demonstrated the impact of ACI in *SWE-agent* (2024): giving the same underlying model a bare Bash shell produced frequent line-offset errors and brittle edits, whereas purpose-built narrow tools (a line-numbered file viewer, an edit primitive with immediate checks, and bounded search) dramatically raised issue-resolution rates. Anthropic formalized this principle in *Writing effective tools for AI agents*: **a tool is a software contract between deterministic host code and a non-deterministic caller.** The same logic applies to browser automation—Playwright MCP exposes a structured Accessibility Tree snapshot rather than forcing the model to guess pixel coordinates.

A production-grade ACI tool enforces four invariants:

1. **High cohesion aligned to task intent, not database tables.** Microservices split `get_order`, `get_shipment`, and `get_customer_address` into three endpoints. Deterministic code chains them in milliseconds; an LLM pays three full reasoning turns and duplicates overlapping fields into context. Prefer 10 crisp, orthogonal tools over 100 overlapping wrappers.
2. **Poka-Yoke (mistake-proofing by construction).** Do not ask the model to remember path rules or fragile line offsets. Confine paths to workspace-relative inputs, lock discrete arguments with `enum` constraints, and replace line-number patches with unique snippet replacement.
3. **Coordinate-bearing slices and hard output bounds.** Never assume a file is 50 lines long or a search returns 3 hits. File reads must carry 1-based line numbers and `startLine`/`endLine` pagination; search must skip build directories, cap file sizes, and bound match counts; every tool output must pass through a global truncation ceiling so a single call cannot blow up the context budget established in [Chapter 3](./ch03-context-and-kv-cache.md).
4. **Actionable error messages.** A bare `Invalid args` triggers blind retries. Return structured guidance stating what failed, what valid bounds are, and which read-only tool to call next.

### Reference Implementation: Workspace Confinement and Poka-Yoke Registry

In the companion harness, [`workspace-tools.ts`](../../code-examples/src/tools/workspace-tools.ts) and [`registry.ts`](../../code-examples/src/tools/registry.ts) enforce these four rules across every tool invocation:

- **Path confinement with dangling-symlink blocking (`resolveSafeWorkspacePath`)**: Resolves `fs.realpath` on the workspace root, blocks lexical `../` traversal, resolves `realpath` on existing targets, and—when a write target does not exist yet (`ENOENT`)—runs `lstat` to reject dangling symlinks before verifying the parent directory's `realpath`. **Explicit security boundary:** user-space `realpath`/`lstat` checks do not eliminate OS-level TOCTOU directory-swap races against concurrent untrusted writers. Untrusted code execution or multi-tenant workloads require mount namespaces, containers, or MicroVMs ([Chapter 6](./ch06-sandbox-and-isolation.md)).
- **Bounded coordinate slicing (`read_file`)**: Caps each read to 200 lines by default, prefixes output with `lines start-end of total`, returns explicit `[READ_OUT_OF_RANGE]` or `[INVALID_RANGE]` errors instead of silent empty strings, and applies `truncateToolOutput(..., 8000)`.
- **Fail-closed unique replacement (`edit_file`)**: Rejects empty `oldText` (preventing `indexOf("") === 0` header corruption), fails cleanly on zero matches or ambiguous multiple matches without touching disk, and directs the caller back to `read_file`.
- **ReDoS-free linear search (`grep_files`)**: Uses literal substring matching (`line.includes(pattern)`) rather than exposing synchronous JavaScript `RegExp` on the Node.js event loop, skips symlinks and `.git`/`node_modules`/`dist`, ignores files above 256,000 bytes, honors `AbortSignal`, and caps hits at 30 lines.
- **Unified argument validation and head+tail truncation (`registry.ts`)**: `validateToolArgs` rejects unknown keys (catching typos instead of silently ignoring them), rejects `NaN`/`Infinity`, and requires `object` parameters to be non-null, non-array objects (`typeof val === "object" && val !== null && !Array.isArray(val)`). `truncateToolOutput` accounts for the truncation banner inside `maxChars` and keeps 70% head + 30% tail when budget allows (because stack traces and test summaries sit at the end). Direct calls in [`agent-loop.ts`](../../code-examples/src/core/agent-loop.ts) default to `8,000` characters, while deferred `tool_invoke` calls default to `6,000` characters (`DeferredMetaToolOptions.maxOutputChars`).

```ts
// Core contract from code-examples/src/tools/workspace-tools.ts
async function resolveSafeWorkspacePath(rootDir: string, relPath: string): Promise<string> {
  const canonicalRoot = await realpath(rootDir);
  const lexicalTarget = path.resolve(canonicalRoot, relPath);
  if (!isWithinRoot(canonicalRoot, lexicalTarget)) {
    throw new Error(`Path traversal blocked: "${relPath}" escapes workspace root.`);
  }
  // Reject broken/dangling symlinks via lstat before checking parent realpath
  // ...
}
```

### Production Code-Editing Engines

While unique substring matching establishes a safe baseline, production coding agents (such as `pi`, Claude Code, and Codex `apply_patch`) address three extra real-world hazards:

| Dimension | Minimal Exact Match (`edit_file`) | Production Editing Engine |
| :--- | :--- | :--- |
| **Matching** | Exact unique substring | Two-stage fallback: exact match first, then normalized whitespace/quote fuzzy match or anchored `apply_patch` hunks |
| **Encoding & EOL fidelity** | Raw UTF-8 read/write | Strips UTF-8 BOM and normalizes line endings only during matching, then restores original BOM and CRLF offsets on write |
| **Staleness & concurrency** | Single serial edit | Requires read-before-edit checks, validates non-overlapping `edits[]`, and serializes per-`realpath` writes while keeping different files parallel |

### Consumer-Contract Rollout and Reversible Cleanup Gates

When exposing existing internal systems to an agent, avoid building a sprawling platform before validating a single loop. Answer five questions first: what capability is needed, who owns it, how the agent consumes it (thin CLI, MCP, or narrow API), what implicit context (tenant, auth, working directory) must be bound, and what the smallest safe change is.

> **Field note (Keith): reversible cleanup gates.** For destructive local hygiene tasks (such as reclaiming disk space across old repositories and caches), safety belongs in the tool contract rather than in prompt admonitions. A four-gate pipeline prevents accidental deletion:
>
> 1. **Read-only physical block audit first** (in my own macOS APFS measurement, copy-on-write cloning made a 60 GB logical build tree yield only 6.4 GB of actual freed physical blocks).
> 2. **Git dirty-state triage**: automatically protect repositories with uncommitted edits while queuing clean directories for review.
> 3. **Static reference scanning**: mark logs, caches, or assets referenced by scripts and configs as `protected`.
> 4. **Never expose `rm` directly**: stage approved targets into an isolated `_to-clean/` directory via atomic `rename` (`link` + `unlink` in [`local-hygiene-mcp-demo.ts`](../../code-examples/src/examples/local-hygiene-mcp-demo.ts), runnable via `npm run demo:mcp-lab`) for human confirmation before permanent deletion.

---

## 4.2 Defeating Tool Bloat: Deferred Discovery and Code Mode

Once an enterprise agent integrates GitHub, Jira, Slack, billing, monitoring, and cloud APIs, tool catalogs grow to hundreds or thousands of endpoints. Injecting every JSON Schema into every turn bloats the static prefix, accelerates Context Rot, and degrades tool selection.

Two complementary patterns solve tool bloat without breaking KV Cache prefix stability.

### Pattern 1: Deferred Tool Search with Fail-Closed Target Authorization

Keep only high-frequency core tools plus a minimal meta-tool pair (`tool_search` and `tool_invoke`) in the static prefix. Register long-tail business tools with `deferred: true` so they never appear in the top-level `tools` array. When needed, the model searches schemas via `tool_search`—appending results at the **tail** of the conversation as normal tool messages without mutating the cached static prefix—and invokes them via `tool_invoke`.

In [`registry.ts`](../../code-examples/src/tools/registry.ts), `getActiveTools()` sorts non-deferred tools by locale-independent UTF-16 code-point order (`compareCodePoint`) to guarantee prefix stability.

**Security hazard:** to the outer loop, every deferred invocation looks like `tool_invoke` (`sideEffect: "write_local"`). Without inner unpacking authorization, a model could invoke an irreversible billing or egress tool through `tool_invoke` and bypass `preToolUse` approval or Lethal Trifecta checks. `DeferredMetaToolOptions` therefore makes `authorizeTarget` mandatory at compile time and fail-closed at runtime:

```ts
// Fail-closed inner authorization inside tool_invoke (code-examples/src/tools/registry.ts)
if (typeof options.authorizeTarget !== "function") {
  return {
    output: `[POLICY_DENIED] Deferred tool "${name}" blocked: authorizeTarget hook is required.`,
    isError: true,
  };
}
const decision = await options.authorizeTarget(
  { id: `deferred:${ctx.step}:${name}`, name, arguments: targetArgs },
  ctx
);
if (decision.action === "deny") {
  return { output: `[POLICY_DENIED] ${decision.reason}`, isError: true };
}
if (decision.action === "ask_human") {
  return {
    output: `[APPROVAL_REQUIRED] ${decision.reason}`,
    isError: true,
    metadata: { requiresApproval: true, targetTool: name },
  };
}
```

### Pattern 2: Programmatic Tool Calling (PTC) and Code Mode

Deferred discovery shrinks tool definitions, but it still sends every intermediate payload through the LLM context across dozens of sequential round-trips. When a task asks to inspect 20 expense reports or aggregate metrics across 12 services, having the model write a 20-line script that runs concurrent calls and filters data inside a sandbox is faster, cheaper, and less error-prone than 20 JSON tool-call turns.

Two production patterns validate this approach:
- **Anthropic Programmatic Tool Calling (PTC)**: Tools declare `allowed_callers` (such as `code_execution_20260120`). Model-written scripts execute inside an isolated container, pause to request host tool calls, receive raw payloads directly into script memory (bypassing model context), and return only a compact summary. Critically, `allowed_callers` is a routing attribute, **not** an authorization boundary—the host must still enforce policy hooks and approvals on every inner call.
- **Cloudflare Code Mode**: Collapses 2,500+ OpenAPI endpoints into two primitives (`search()` and `execute()` against typed specs inside an isolated JavaScript runtime), holding static tool exposure near ~1,000 tokens.

The reference bridge [`ptc-runner.ts`](../../code-examples/src/tools/ptc-runner.ts) (`ProgrammaticToolBridge`) demonstrates four non-negotiable host-side invariants (in-process callback simulation for offline tests; production multi-tenant code must run inside a MicroVM, container, or isolate sandbox communicating over RPC):

1. **Raw payload bypass with complete audit**: Large intermediate lists stay inside the script while `EventBus` records every inner `tool_call_completed` event.
2. **`allowedCallers` + host policy hook**: Direct-only irreversible tools fail with `[PTC_CALLER_DENIED]`; allowed tools still traverse `preToolUse`, `validateToolArgs`, and `AbortSignal`.
3. **Zero-`await` synchronous quota and audit-ID reservation**: `reservedCalls` increments synchronously before the first `await`, preventing concurrent `Promise.all` calls from breaching `maxToolCalls` or colliding on audit IDs.
4. **Zero-payload shadow taint history (`workingMessages`)**: Even though raw tool results bypass the model prompt, the bridge appends content-free `{ toolName, provenance }` shadow entries so an in-script `read_crm` → `send_email` sequence immediately triggers the Lethal Trifecta guard ([Chapter 9](./ch09-security-and-least-agency.md)).

| Dimension | Static Tool Calling | Deferred Tool Search | PTC / Code Mode |
| :--- | :--- | :--- | :--- |
| **Catalog size** | 5–20 high-frequency tools | Tens to hundreds of long-tail tools | Massive APIs (hundreds to 2,500+ endpoints) or batch transforms |
| **Intermediate payloads** | Flows through LLM context every turn | Flows through LLM context every turn | Filtered in sandbox memory; only compact summaries enter context |
| **KV Cache impact** | Optimal if small and deterministically sorted | Minimal fixed prefix; search results append at tail | Minimal fixed execution entry (~1,000 tokens) |
| **Security dependency** | Per-call `preToolUse` | Mandatory inner `authorizeTarget` unpacking | Isolated sandbox + `allowedCallers` + host `preToolUse` + shadow taint |

### Avoiding the "MCP Context Tax": Thin CLI + Disk Snapshots vs MCP

When a coding agent already owns a controlled shell and filesystem, mounting a 20-tool browser MCP server that streams full Accessibility Trees into conversation history can burn substantial token budget on every turn. For shell-equipped coding agents doing occasional inspections, lightweight CLIs that write snapshots to disk on demand (such as `agent-browser` or `playwright-cli`, paired with a short `SKILL.md`) keep fixed tool overhead near zero. Reserve MCP or Code Mode for shell-less remote/multi-tenant agents that need standardized OAuth and typed tool contracts ([Chapter 13](./ch13-open-protocol-stack.md)).

---

## 4.3 Agent Skills (`SKILL.md`) and `AGENTS.md`: Progressive Disclosure

After wiring tools, teams hit a second scaling wall: **procedural knowledge bloat**. Dumping 40 domain SOPs (migration audits, incident checklists, release playbooks) into the system prompt resurrects Context Rot; hardcoding them into rigid scripts destroys flexibility.

Under the Linux Foundation's Agentic AI Foundation (AAIF), open standards converged on a clean split between repository-level contracts (`AGENTS.md`) and portable task-level skill packages (`SKILL.md`):

| Dimension | `AGENTS.md` | Agent Skills (`SKILL.md`) |
| :--- | :--- | :--- |
| **Role** | Always-on repository contract ("onboarding doc" for one repo) | On-demand portable task SOP with optional `references/` and `scripts/` |
| **Loading stage** | Loaded into static system prefix (root or nearest directory) | Three-stage progressive disclosure |
| **Typical content** | Build/test/lint commands, repo layout, coding rules | PostgreSQL DDL lock audits, security sweeps, PDF generation pipelines |

**Three-stage progressive disclosure** keeps prefixes tiny and KV-cache-friendly:
1. **Stage 1 (Discovery)**: Scan skill directories at startup and inject only `name` + `description` from each `SKILL.md` YAML frontmatter into the sorted static prefix.
2. **Stage 2 (Activation)**: When a task matches a skill's `description`, load the full `SKILL.md` instructions via a read-only `activate_skill` tool—appending it at the conversation tail.
3. **Stage 3 (Execution)**: Read `references/` or run deterministic `scripts/` only when explicitly required by the active step.

[`skill-loader.ts`](../../code-examples/src/skills/skill-loader.ts) implements this loader in under 150 zero-dependency lines (`parseSkillFrontmatter`, `discoverSkills` sorted by `compareCodePoint`, `formatSkillDiscoveryIndex`, `activateSkill`, and `loadAgentsContract`). Four practical rules matter in production:
- Missing `description` is a hard skip (the model cannot route Stage 1 without it).
- Write explicit trigger conditions *and* exclusion boundaries in `description` so overlapping skills do not fire simultaneously.
- Replace vague personas ("act like a senior engineer") with verifiable rules and anti-pattern checklists.
- For mandatory compliance skills, enforce a read-receipt check inside `preToolUse` before allowing protected write tools, and disable caller-supplied skill-body overrides in production ([Chapter 9](./ch09-security-and-least-agency.md)).

---

## 4.4 Failure Modes, Concurrency Quotas, and Anti-Patterns

Before shipping a tool and skill layer, eliminate five recurring production failures:

1. **Unsandboxed Code Mode**: Wiring `execute()` to host `eval` or a privileged `child_process` hands root access to an untrusted indirect prompt injection. Isolate every script execution ([Chapter 6](./ch06-sandbox-and-isolation.md)).
2. **Vague skill descriptions**: Generic descriptions ("helps with backend issues") cause routing collapse—either missing activation or loading three irrelevant SOPs at once.
3. **Security red lines written only in prose**: Putting "never run `DROP TABLE` or read `.env`" inside `AGENTS.md` or `SKILL.md` is collaboration guidance, not an access control. Enforce hard gates in deterministic hooks.
4. **Static tool schemas never tuned from failure logs**: Audit `[INVALID_ARGUMENTS]` and `[EDIT_FAILED]` rates; clarifying one parameter description or adding a format example routinely outperforms adding 500 words to the system prompt.
5. **Parallel tool-call quota oversubscription and `isError: true` retry storms**: When `parallel_tool_calls` launches 20 expensive calls (such as multimodal generation or paid external APIs) against 1 remaining slot, an async check-then-deduct pattern admits all 20. Scoping quotas to a single session instead of a shared parent/subagent `taskId` also allows subagents to multiply limits. Equally damaging, returning `isError: true` on quota exhaustion convinces models they hit a transient error and triggers infinite retry loops.

The reference guard [`task-quota-guard.ts`](../../code-examples/src/tools/task-quota-guard.ts) (`TaskQuotaGuard`, verified by [`cloud-production-guards.test.ts`](../../code-examples/tests/cloud-production-guards.test.ts)) closes all four states deterministically:

```ts
// Core four-state contract in code-examples/src/tools/task-quota-guard.ts
// 1. Check + reserve task & bucket capacity synchronously BEFORE the first `await`
//    (use atomic counters or conditional writes across multiple processes).
// 2. Quota exhausted -> return non-retryable soft rejection (`isError: false`) with explicit guidance
//    to reuse existing artifacts or take an alternative path.
// 3. Explicit failure / thrown error -> refund capacity strictly once.
// 4. Timeout / unknown outcome -> retain reservation under a unique `reservationId` and propagate
//    `preservePendingIntent: true` until reconciled once via `reconcileUnknown(reservationId, ...)`.
```

Maintain two strict boundaries around soft rejections: (a) reserve `isError: false` soft rejections strictly for expected business control states—real system faults must remain `isError: true`, and telemetry must count soft rejections separately so dashboards stay honest; (b) neither soft rejections nor unknown outcomes may be persisted as durable `"succeeded"` idempotency receipts ([`durable-runner.ts`](../../code-examples/src/runtime/durable-runner.ts) enforces this across initial execution, crash recovery, and replay), and call-count quotas never substitute for exact provider cost ledgers ([Chapter 11](./ch11-observability-and-economics.md)).

---

## Verify Locally & References

- Run tool, skill, and PTC tests: `cd code-examples && npm ci && npm test`
- Run the 20-caller concurrency quota regression tests: `npm run build && node --test --test-name-pattern="TaskQuotaGuard" dist/tests/cloud-production-guards.test.js`
- Run the zero-mock hygiene staging lab: `npm run demo:mcp-lab`
- Continue to [Chapter 5: Memory, File-First Architecture, and ACL Hybrid Retrieval](./ch05-memory-and-filesystem.md) · Canonical sources: [Appendix B (150 Primary References)](../../appendix/appendix-b-references.md)
