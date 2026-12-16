/**
 * Curated English Preview Edition (`/en/`) for international readers of
 * "AI Agent Engineering (v2.2, 2026): From Model + Harness to Production Control Planes".
 */

export const EN_PAGES = [
  {
    slug: "",
    navTitle: "Overview & Quickstart",
    title: "AI Agent Engineering (v2.2) — English Preview",
    description:
      "A zero-dependency TypeScript reference harness for testing tool execution, permissions, approvals, and crash recovery. GuardedHarness 100% vs NaiveLoop 20% on offline regression fixtures, 83 tests, 12-invariant conformance suite, and English browser labs.",
    bodyHtml: `
      <div class="part-kicker">ENGLISH PREVIEW · v2.2 (2026)</div>
      <h1>What happens when a tool call is cut off halfway through?</h1>
      <p>Run a zero-dependency TypeScript reference harness that tests whether a truncated response can trigger a file write, whether restricted documents distort search rankings, and whether retrying an approved refund executes it twice.</p>
      <p>
        <a class="cta-primary" href="./labs/#acl" style="display:inline-block;margin:6px 8px 6px 0">Try the permission-filtering lab →</a>
        <a class="cta-secondary" href="#quickstart" style="display:inline-block;margin:6px 8px 6px 0;color:var(--text);border-color:var(--border-strong);background:var(--bg-soft)">30-second local verification</a>
        <a class="cta-secondary" href="https://github.com/xiaoxiath/ai-agent-engineering/blob/main/code-examples/src/conformance/harness-conformance.ts" target="_blank" rel="noopener noreferrer" style="display:inline-block;margin:6px 0;color:var(--text);border-color:var(--border-strong);background:var(--bg-soft)">Inspect the conformance suite</a>
      </p>

      <h2 id="benchmark">Offline Harness Comparison (Deterministic Regression Fixtures)</h2>
      <p>Running <strong>20 hand-written regression cases × 5 trials (100 runs per harness)</strong> across Coding, ACL Hybrid Retrieval, Enterprise HITL Approvals, and Long-Context Compaction:</p>
      <table>
        <thead><tr><th>Harness Variant</th><th>Overall pass^5</th><th>Coding</th><th>ACL Retrieval</th><th>Enterprise HITL</th><th>Long Context</th></tr></thead>
        <tbody>
          <tr><td><code>NaiveLoop</code> (minimal baseline)</td><td><strong>20.0%</strong></td><td>40%</td><td>20%</td><td>20%</td><td>0%</td></tr>
          <tr><td><code>GuardedHarness</code> (reference implementation)</td><td><strong>100.0%</strong></td><td>100%</td><td>100%</td><td>100%</td><td>100%</td></tr>
        </tbody>
      </table>
      <p style="font-size:13.5px;color:var(--text-muted)"><em>Scope note:</em> Both harnesses receive identical inputs per task, but the baseline deliberately omits selected controls, several cases exercise the same failure class, and compaction cases call no model. These scores describe the included deterministic fixtures—not live-model accuracy or production failure rates.</p>

      <h2 id="quickstart">Verify in ~30 Seconds (Node.js &gt;= 22, Zero Runtime Dependencies)</h2>
      <pre class="code-block"><code>git clone https://github.com/xiaoxiath/ai-agent-engineering.git
cd ai-agent-engineering/code-examples &amp;&amp; npm ci
npm run eval:offline      # GuardedHarness 100/100 vs NaiveLoop 20/100
npm run test:conformance  # 12/12 Fail-Closed Harness Conformance Scorecard
npm test                  # 83 tests (cloud guards, interaction races, UI projection, HTTP MCP, gateway &amp; e2e)
npm run demo:interaction  # Ch. 14 multi-client approvals, browser takeover epoch, SecretRef &amp; Canvas conflict</code></pre>

      <div class="hero-formula" style="margin:18px 0">Production Agent System = Model + Harness + Control Plane</div>
      <p><strong>About the full monograph</strong>: 16 Chapters + 5 Appendices (~170k Chinese characters), 46 bespoke vector SVG diagrams, and a MIT-licensed TypeScript reference harness. This English Preview provides an overview, six chapter guides, a production launch checklist, and full English interactive browser labs.</p>

      <h2>English Guides &amp; Interactive Labs</h2>
      <ul>
        <li><a href="./labs/"><strong>Interactive Browser Labs (English)</strong> — Cache Costs, Hybrid Search &amp; Document ACL, and Trace Replay</a></li>
        <li><a href="./ch01/"><strong>Chapter 1</strong> — Three-Layer Architecture &amp; Six-Level Evidence Ladder</a></li>
        <li><a href="./ch02/"><strong>Chapter 2</strong> — Minimal 44-Line Loop, Truncated Tool Guards &amp; Dual-Queue Steering</a></li>
        <li><a href="./ch03/"><strong>Chapter 3 &amp; 11</strong> — Context Engineering, KV Cache Economics &amp; Cost per Solved Task</a></li>
        <li><a href="./ch08/"><strong>Chapter 8</strong> — Control Plane, Event Sourcing, File Locks &amp; Effectively-Once Idempotency</a></li>
        <li><a href="./ch09/"><strong>Chapter 9</strong> — Security, Lethal Trifecta, Single-Use Approvals &amp; MCP Tool Pinning</a></li>
        <li><a href="./ch14/"><strong>Chapter 14</strong> — Agent Interaction Engineering: IOM, Reversibility Law &amp; Co-Driving State Machines</a></li>
        <li><a href="./checklist/"><strong>Appendix C</strong> — Production Launch Security &amp; Reliability Checklist</a></li>
      </ul>
    `,
  },
  {
    slug: "ch01",
    navTitle: "Ch01 · Model + Harness + Control Plane",
    title: "Chapter 1: From Model Races to Harness Engineering",
    description: "Why production Agent reliability requires separating Model, Deterministic Harness, and Control Plane.",
    bodyHtml: `
      <div class="part-kicker">CHAPTER 1 · FOUNDATIONS</div>
      <h1>From Model Races to Harness Engineering</h1>
      <p>Prototype agents fail in production when three lifecycles are tangled into one file: model HTTP calls, tool execution loops, and approval/persistence state. Decouple every production system into three strict layers:</p>
      <ul>
        <li><strong>Model (Probabilistic Reasoning Core)</strong>: Accepts structured <code>ModelRequest</code> and emits <code>ModelResponse</code> with explicit <code>finishReason</code> (<code>stop</code>, <code>tool_calls</code>, <code>length</code>, <code>content_filter</code>, <code>error</code>).</li>
        <li><strong>Harness (Single-Session Deterministic Shell)</strong>: Enforces tool contracts, KV-cache prefix stability, compaction, fail-closed policy hooks, budget ceilings, and zero-orphan tool result pairing.</li>
        <li><strong>Control Plane (Multi-Session Orchestration &amp; Governance)</strong>: Owns append-only event sourcing, crash-safe checkpoints, lease fencing, Git Worktree isolation, and protocol gateways (MCP / A2A / ACP / AG-UI).</li>
      </ul>
      <h2>The Six-Level Evidence Ladder</h2>
      <p>Never substitute an earlier green signal for end-to-end reality:</p>
      <ol>
        <li><strong>Local edit</strong> (files changed on disk) ≠</li>
        <li><strong>Committed</strong> (clean diff &amp; pre-commit verified) ≠</li>
        <li><strong>CI green</strong> (independent clean-room tests pass) ≠</li>
        <li><strong>Build succeeded</strong> (artifacts packaged reproducibly) ≠</li>
        <li><strong>Preview reachable</strong> (staging/live routes verified) ≠</li>
        <li><strong>Production &amp; real users healthy</strong> (telemetry, SLOs &amp; rollback ready).</li>
      </ol>
      <p>Full Chapter 1 (Chinese): <a href="../../ch01/">Chapter 1 →</a> · Source: <a href="https://github.com/xiaoxiath/ai-agent-engineering/blob/main/code-examples/src/core/types.ts" target="_blank" rel="noopener noreferrer"><code>src/core/types.ts</code></a></p>
    `,
  },
  {
    slug: "ch02",
    navTitle: "Ch02 · Minimal Loop & Harness Kernel",
    title: "Chapter 2: Minimal Agent Loop & Deterministic Harness Kernel",
    description: "Start with a 44-line loop, then add truncated tool guards, two-phase authorization, doom-loop pairing, and dual-queue steering.",
    bodyHtml: `
      <div class="part-kicker">CHAPTER 2 · HARNESS KERNEL</div>
      <h1>Minimal Agent Loop &amp; Deterministic Harness Kernel</h1>
      <p>Every production agent wraps a 44-line four-step skeleton (<code>src/examples/minimal-50-line-loop.ts</code>): call model → return if no tool calls → refuse abnormal finish reasons → execute tools and append paired <code>role: "tool"</code> observations.</p>
      <h2>Four Non-Negotiable Production Guards</h2>
      <ol>
        <li><strong>Truncated &amp; Abnormal Finish Guard (INV-01)</strong>: When upstream returns <code>finishReason: "length"</code>, <code>"content_filter"</code>, or <code>"error"</code> alongside syntactically valid <code>tool_calls</code>, execute <strong>ZERO</strong> tools and append paired error tool results.</li>
        <li><strong>Two-Phase Batch Authorization</strong>: Phase A pre-authorizes the full tool batch before any side effect runs; Phase B re-checks live taint before each individual call so intra-batch exfiltration (<code>read_crm</code> → <code>send_email</code>) is blocked.</li>
        <li><strong>Zero-Orphan Pairing on Abort &amp; Doom Loop (INV-02)</strong>: Whether halted by <code>AbortSignal</code> or repeated identical call signatures, every unexecuted <code>tool_call_id</code> receives a synthetic error result so resumed transcripts remain protocol-valid.</li>
        <li><strong>Dual-Queue Mid-Run Steering</strong>: <code>steer()</code> injects user corrections after the active tool batch closes cleanly; <code>followUp()</code> drains only after natural stop and optional <code>onTurnEnd</code> Stop Hook verification.</li>
      </ol>
      <p>Try it live in the browser: <a href="../labs/#trace">Interactive Trajectory Replayer →</a> · Full chapter (Chinese): <a href="../../ch02/">Chapter 2 →</a></p>
    `,
  },
  {
    slug: "ch03",
    navTitle: "Ch03 & Ch11 · KV Cache & Model Cost",
    title: "Chapters 3 & 11: Context Engineering, KV Cache & Model Selection Economics",
    description: "Eliminate O(T^2) bills with deterministic prefixes, integer picodollar ledgers, and Cost-per-Solved-Task model tiering.",
    bodyHtml: `
      <div class="part-kicker">CHAPTERS 3 &amp; 11 · CONTEXT &amp; ECONOMICS</div>
      <h1>KV Cache Economics &amp; Cost per Solved Task</h1>
      <p>In multi-turn agents, uncached input tokens grow quadratically as <strong>O(T²)</strong>. Inserting a dynamic timestamp at the top of the system prompt or sorting tool schemas non-deterministically breaks prefix caching and multiplies bills by 5×–10×.</p>
      <h2>Optimize Cost per Solved Task — Not Sticker $/MTok</h2>
      <p>Switching to a model priced 5× lower per token often <em>increases</em> real spend when weaker tool adherence causes 10 extra retry turns or fails 70% of tasks. Measure:</p>
      <div class="hero-formula" style="margin:14px 0">Cost per Solved Task = Average Run Cost / pass@1 (or pass^k)</div>
      <ul>
        <li><strong>Tier 0 (Zero-LLM)</strong>: Deterministic code for schema validation, regex/AST checks, and heartbeat change detection.</li>
        <li><strong>Tier 1 (Lightweight)</strong>: Contextual headers, single-turn extraction, and high-volume classification.</li>
        <li><strong>Tier 2 (Workhorse)</strong>: Parallel read-only subagent exploration and routine edits.</li>
        <li><strong>Tier 3 (Frontier + Reasoning Effort)</strong>: Complex planning, debugging, and adversarial review—tuning <code>reasoning_effort</code> per step and pinning one model per KV-cached session (never hot-swap models mid-session).</li>
      </ul>
      <p>Model bills in exact integer picodollars (<code>BigInt</code>) and fail-close whenever upstream omits or emits conflicting usage telemetry (<strong>INV-05</strong>).</p>
      <p>Experiment now: <a href="../labs/#cost">Interactive KV Cache &amp; Model Cost Simulator →</a> · Full chapters (Chinese): <a href="../../ch03/">Chapter 3</a> · <a href="../../ch11/">Chapter 11</a></p>
    `,
  },
  {
    slug: "ch08",
    navTitle: "Ch08 · Control Plane & Durability",
    title: "Chapter 8: Control Plane, Event Sourcing & Durable Execution",
    description: "Crash recovery, monotonic event logs, POSIX Lamport Bakery file locks, effectively-once idempotency, and write-once immutable callbacks.",
    bodyHtml: `
      <div class="part-kicker">CHAPTER 8 · CONTROL PLANE &amp; DURABILITY</div>
      <h1>Event Sourcing, Fencing &amp; Effectively-Once Idempotency</h1>
      <p>When a process crashes mid-tool or sleeps 12 hours awaiting human approval, in-memory loops vanish. Production Control Planes separate execution from durable state:</p>
      <ul>
        <li><strong>Append-Only Event Log</strong>: Strict monotonic sequence numbers serialized via POSIX Lamport Bakery ticket directories (zero fixed-path <code>unlink</code> TOCTOU races), with atomic torn-trailing-line recovery and fail-loud corruption errors.</li>
        <li><strong>Cross-Session <code>(tenantId, idempotencyKey)</code> Ledger</strong>: Bind idempotency keys to immutable business IDs (never mutable amounts or session IDs), write a <code>"pending"</code> intent before executing external side effects, allow safe retries after retryable errors, and require fail-closed <code>reconcile()</code> on crash recovery.</li>
        <li><strong>Write-Once Immutable Callbacks (<code>src/runtime/immutable-callback.ts</code>)</strong>: Freeze async completion results into CAS storage before push/poll consumers read them, snapshotting caller inputs before the first <code>await</code> and enforcing a strict RFC 8259 JSON profile (fatal UTF-8, no duplicate keys, no unsafe &gt;53-bit integers) so concurrent writers converge on one SHA-256 digest.</li>
        <li><strong>Cluster Scale-Out</strong>: Replace local files with transactional PostgreSQL (<code>code-examples/infra/schema.sql</code> with <code>lease_epoch</code> fencing) or durable execution engines like Temporal or Restate.</li>
      </ul>
      <p>Full chapter (Chinese): <a href="../../ch08/">Chapter 8 →</a> · Failure case: <a href="https://github.com/xiaoxiath/ai-agent-engineering/blob/main/code-examples/cases/tainted-checkpoint-replay/README.md" target="_blank" rel="noopener noreferrer"><code>cases/tainted-checkpoint-replay</code></a></p>
    `,
  },
  {
    slug: "ch09",
    navTitle: "Ch09 · Security & Least Agency",
    title: "Chapter 9: Agent Security, Threat Models & Least Agency",
    description: "Break the Lethal Trifecta deterministically, bind single-use human approvals, and pin MCP tool definitions.",
    bodyHtml: `
      <div class="part-kicker">CHAPTER 9 · SECURITY &amp; TRUST</div>
      <h1>Breaking the Lethal Trifecta Deterministically</h1>
      <p>System prompt admonitions cannot stop indirect prompt injection. Enforce structural fail-closed boundaries in deterministic host code:</p>
      <ol>
        <li><strong>Fail-Closed Tool Registry</strong>: Unknown tools are denied; tools lacking an explicit <code>sideEffect</code> classification default to requiring human approval.</li>
        <li><strong>Monotonic Lethal Trifecta Guard (INV-06)</strong>: Once a session accesses private data AND ingests untrusted external input (including across Tier-2 context compactions), outbound network egress is deterministically blocked.</li>
        <li><strong>Action-Bound Single-Use Approvals (INV-07)</strong>: Bind every human approval to <code>(sessionId, callId, toolName, sha256(canonicalArgs))</code> plus <code>expiresAt</code> and <code>expectedStateHash</code>, consuming it atomically on execution (and layering HMAC/asymmetric signatures across untrusted channels).</li>
        <li><strong>MCP Tool Pinning (INV-08)</strong>: Hash every remote tool's description, schema, and side-effect level on first trust (TOFU) to block silent rug-pull mutations.</li>
      </ol>
      <p>Full chapter (Chinese): <a href="../../ch09/">Chapter 9 →</a> · Try ACL pre-filtering: <a href="../labs/#acl">Hybrid Search &amp; Document Permissions Lab →</a></p>
    `,
  },
  {
    slug: "ch14",
    navTitle: "Ch14 · Agent Interaction Engineering",
    title: "Chapter 14: Agent Interaction Engineering — From Chatboxes to Human-Agent Control Loops",
    description: "Presence × Consequence coordinate plane, Reversibility Exchange Law, 5-object IOM, 4 logical channels (incl. Out-of-Band SecretRef), and dual approval/takeover state machines.",
    bodyHtml: `
      <div class="part-kicker">CHAPTER 14 · INTERACTION ENGINEERING</div>
      <h1>From Chatboxes to Controllable Human-Agent Systems</h1>
      <p>Plain chat boxes fail production agents because blocking requests get buried in scrolling logs, one input box blurs <code>steer</code> / <code>interrupt</code> / <code>revoke_capability</code>, and missing reversibility triggers approval fatigue. Keep the three-layer formula intact and model human-agent interaction through <strong>five first-class Control Plane objects (IOM)</strong>:</p>
      <ol>
        <li><strong>Status Projection</strong>: Privacy-whitelisted attention state (<code>idle | working | blocked{kind} | done | error</code>, inspired by Pi's <code>OSC 7501</code>).</li>
        <li><strong>Persistent Request</strong>: Strictly separate <code>question</code> (never mints an <code>ApprovalGrant</code>), <code>approval</code> (four-state lifecycle: <code>pending → answered → delivered → executed</code> + <code>delivery_failed</code>, wired into <code>preToolUse</code> via <code>createInteractionExecutionHook</code>), <code>secret</code> (out-of-band <code>SecretRef</code> vault, invisible to model/logs), and <code>takeover</code>.</li>
        <li><strong>Versioned Artifact</strong>: Turn-scoped diffs, plans, and canvases with <code>baseRevision</code> conflict checks and strictly monotonic revisions across <code>undoEdit()</code> (defeating ABA overwrites) so agent proposals never clobber concurrent human edits.</li>
        <li><strong>Command-Identified Steering Queue</strong>: Deduplicates retries via <code>commandId</code> fingerprint checks and preserves user drafts when another device consumes a queued turn first.</li>
        <li><strong>Shared Control Lease</strong>: Synchronous <code>draining</code> mutual-exclusion barrier + monotonic <code>epoch</code> + mandatory post-release <code>domRefVersion</code> validation so stale queued agent clicks execute zero times after human takeover.</li>
      </ol>
      <p><strong>Reversibility Exchange Law</strong>: Every level you lift an action's reversibility (Worktree, Turn Checkpoint, <code>_to-clean/</code> staging, 5s Undo), synchronous approval friction legally drops one level—trading infrastructure for autonomy and slashing rubber-stamp rates (&lt;2s approvals).</p>
      <p><strong>Deterministic UI Information Architecture (<code>ui-projection.ts</code>)</strong>: Enforces L0–L3 visibility boundaries (L0 pending requests &amp; terminal errors bypass all collapsing/snoozing; L3 secrets &amp; model-only truncation footers are stripped server-side), groups consecutive read-only steps <em>before</em> disclosure filtering so write/approval boundaries never vanish, renders approval cards with head+tail middle truncation and visible BiDi escaping (<code>[U+202E]</code>), and builds revision-bound delivery evidence cards isolated from untrusted model prose.</p>
      <p>Run the multi-client race &amp; projection demo: <code>cd code-examples &amp;&amp; npm run demo:interaction</code> · Full chapter (Chinese): <a href="../../ch14/">Chapter 14 →</a></p>
    `,
  },
  {
    slug: "checklist",
    navTitle: "Appendix C · Launch Checklist",
    title: "Appendix C: Production Launch Security & Reliability Checklist",
    description: "Pre-launch engineering checklist spanning Harness Kernel, Context, ACL Retrieval, Sandbox, Durability, Security, Evals, Gateway, and Protocols.",
    bodyHtml: `
      <div class="part-kicker">APPENDIX C · PRODUCTION CHECKLIST</div>
      <h1>Production Launch Security &amp; Reliability Checklist</h1>
      <ul>
        <li><strong>Kernel &amp; Context</strong>: Explicit 9-state <code>StopReason</code>; zero tool execution on truncated/abnormal <code>finishReason</code>; code-point sorted tool schemas &amp; stable static prefix; monotonic taint preserved across compaction.</li>
        <li><strong>Tools &amp; Memory</strong>: Realpath-confined filesystem tools; zero-<code>await</code> task quota reservation (<code>TaskQuotaGuard</code>); document-level ACL <strong>pre-filtering</strong> before BM25 IDF and vector search (<strong>INV-04</strong>); write gate blocking untrusted external memory poisoning.</li>
        <li><strong>Isolation &amp; Control Plane</strong>: OS/MicroVM sandbox with secret-free egress proxy; Git Worktree for parallel writers; cross-session <code>(tenantId, immutableBusinessKey)</code> idempotency with write-ahead <code>pending</code> + fail-closed <code>reconcile()</code>; write-once immutable callbacks.</li>
        <li><strong>Security &amp; Evals</strong>: Monotonic Lethal Trifecta egress block; single-use bound approvals with TTL &amp; state hash; MCP tool-pinning; track both <code>pass@k</code> and <code>pass^k</code> against deterministic final-state graders and the Six-Level Evidence Ladder.</li>
        <li><strong>Gateway &amp; Economics</strong>: Native protocol passthrough (preserve thinking signatures &amp; cache breakpoints); bounded wire-byte request limits (local 413 = zero upstream calls; upstream 413 never fails over); HRW cache-affinity routing with strict ZDR filtering; <code>PRE_COMMIT</code> vs <code>COMMITTED</code> SSE boundary; exact integer budget guard + fail-closed missing telemetry.</li>
        <li><strong>Progressive Rollout</strong>: L0 Shadow Mode → L1 Human-Gated Writes → L2 Policy-Scoped Autonomy → L3 Continuous Regression &amp; Kill-Switch.</li>
      </ul>
      <p>Run the reference harness conformance suite: <code>cd code-examples &amp;&amp; npm run test:conformance</code> · Full checklist (Chinese): <a href="../../appendix-c/">Appendix C →</a></p>
    `,
  },
];
