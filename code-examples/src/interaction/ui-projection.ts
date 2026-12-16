/**
 * Chapter 14 (§14.6): Deterministic UI Information Architecture & View Projections.
 *
 * Pure, side-effect-free projection functions separating authoritative control-plane facts
 * from untrusted model prose:
 * 1. `mergeStreamingEntry` & `projectTimeline`: Normalize -> Fail-Closed Read-Only Grouping ->
 *    Disclosure Policy (never filtering before grouping so write/request boundaries cannot vanish).
 * 2. `projectApprovalCard`: Authoritative deterministic card with canonical args, visible
 *    invisible/BiDi escaping, head+tail middle truncation, exact `now > expiresAt` TTL parity,
 *    and isolated `untrustedNote`.
 * 3. `projectDeliverySummary`: Net artifact changes (cancelling create+delete), revision-bound
 *    verification evidence, explicit unverified/stale gaps, and isolated model note.
 * 4. `projectInboxBadges`: Cross-thread badge aggregation over all buckets (including snoozed/settled),
 *    parent/child request deduplication, simultaneous error+pending accounting, and monotonic read cursor.
 */

import type {
  ApprovalInteractionRequest,
  ApprovalScope,
  ConsequenceLevel,
  DisclosureLevel,
  InboxBucket,
  InteractionRequest,
  TimelineEntry,
} from "./contracts.js";

function assertFiniteTimestamp(value: number, name: string): void {
  if (!Number.isFinite(value)) {
    throw new RangeError(`${name} must be a finite number`);
  }
}

function assertNonNegativeSafeInt(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

function assertFiniteJsonNumbers(value: unknown, path = "arguments", seen = new WeakSet<object>()): void {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new RangeError(`${path} must not contain non-finite number (${String(value)})`);
    }
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) {
    throw new RangeError(`${path} must not contain circular references`);
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertFiniteJsonNumbers(value[i], `${path}[${i}]`, seen);
    }
  } else {
    const obj = value as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      assertFiniteJsonNumbers(obj[key], `${path}.${key}`, seen);
    }
  }
  seen.delete(value);
}

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Direct canonical JSON serializer preserving own keys (including `"__proto__"`) without
 * building intermediate plain objects — identical key ordering contract to `policy-engine.ts`.
 */
function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const entries = Object.keys(obj)
    .sort(compareCodePoint)
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`);
  return `{${entries.join(",")}}`;
}

/** Strips OSC/CSI terminal escape sequences plus ALL Unicode control (`Cc`) and format/BiDi (`Cf`) chars. */
export function stripUnsafeProseControls(text: string): string {
  const withoutOsc = text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  const withoutCsi = withoutOsc.replace(/(?:\x1b\[|\u009b)[0-?]*[ -/]*[@-~]/g, "");
  return withoutCsi
    .replace(/[\r\n\u0085\u2028\u2029]+/g, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .trim();
}

/**
 * Renders control, zero-width, line/paragraph separators, and BiDi characters explicitly by
 * Unicode code point (e.g. `[U+202E]`) rather than deleting them, preserving raw byte semantics.
 */
export function escapeInvisibleVisibly(text: string): string {
  let out = "";
  for (const ch of text) {
    if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(ch)) {
      const hex = ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
      out += `[U+${hex}]`;
    } else {
      out += ch;
    }
  }
  return out;
}

function sliceCodePoints(text: string, maxCodePoints: number): { readonly text: string; readonly truncated: boolean } {
  const chars = Array.from(text);
  if (chars.length <= maxCodePoints) {
    return { text, truncated: false };
  }
  return { text: chars.slice(0, maxCodePoints).join(""), truncated: true };
}

function normalizeEntry(raw: TimelineEntry): TimelineEntry {
  // Fail-closed: conflicting `status === "error"` upgrades to `tool_error`; `status === "running"` on `tool_ok` upgrades to `tool_running`.
  let kind = raw.kind;
  let status = raw.status;
  if (status === "error" && (kind === "tool_ok" || kind === "tool_running")) {
    kind = "tool_error";
  } else if (kind === "tool_error" && status !== "error") {
    status = "error";
  } else if (kind === "tool_ok" && status === "running") {
    kind = "tool_running";
  } else if (kind === "tool_running" && status === undefined) {
    status = "running";
  } else if (kind === "tool_ok" && status === undefined) {
    status = "ok";
  }

  if (raw.updateSeq !== undefined) {
    assertNonNegativeSafeInt(raw.updateSeq, `entry(${raw.id}).updateSeq`);
  }

  let validRawBytes =
    raw.rawBytes !== undefined && Number.isSafeInteger(raw.rawBytes) && raw.rawBytes >= 0
      ? raw.rawBytes
      : undefined;
  let validShownBytes =
    raw.shownBytes !== undefined && Number.isSafeInteger(raw.shownBytes) && raw.shownBytes >= 0
      ? raw.shownBytes
      : undefined;
  // Contradictory truncation telemetry (shownBytes > rawBytes) degrades honestly to unknown size.
  if (validRawBytes !== undefined && validShownBytes !== undefined && validShownBytes > validRawBytes) {
    validRawBytes = undefined;
    validShownBytes = undefined;
  }

  const normalized: Record<string, unknown> = { ...raw, kind };
  if (status !== undefined) normalized["status"] = status;
  else delete normalized["status"];
  if (validRawBytes !== undefined) normalized["rawBytes"] = validRawBytes;
  else delete normalized["rawBytes"];
  if (validShownBytes !== undefined) normalized["shownBytes"] = validShownBytes;
  else delete normalized["shownBytes"];

  return normalized as unknown as TimelineEntry;
}

function isTerminalEntry(entry: TimelineEntry): boolean {
  return (
    entry.kind === "tool_ok" ||
    entry.kind === "tool_error" ||
    entry.status === "ok" ||
    entry.status === "error"
  );
}

/**
 * Pure monotonic streaming merger for live timeline entries:
 * - Updates the same stable `id` in place without wiping defined fields with `undefined`.
 * - Rejects late `"running"` frames after an entry has reached terminal `ok`/`error`.
 * - Never downgrades a terminal `tool_error` back to `tool_ok`.
 * - Rejects out-of-order frames with a lower `updateSeq`.
 */
function hasInvalidByteField(raw: TimelineEntry): boolean {
  const rawProvided = raw.rawBytes !== undefined;
  const shownProvided = raw.shownBytes !== undefined;
  if (!rawProvided && !shownProvided) return false;
  const rawValid = !rawProvided || (Number.isSafeInteger(raw.rawBytes) && raw.rawBytes! >= 0);
  const shownValid = !shownProvided || (Number.isSafeInteger(raw.shownBytes) && raw.shownBytes! >= 0);
  if (!rawValid || !shownValid) return true;
  if (rawProvided && shownProvided && raw.shownBytes! > raw.rawBytes!) return true;
  return false;
}

export function mergeStreamingEntry(
  existing: TimelineEntry | undefined,
  incoming: TimelineEntry
): TimelineEntry {
  const incomingBytesInvalid = hasInvalidByteField(incoming);
  const next = normalizeEntry(incoming);
  if (!existing) return next;
  const cur = normalizeEntry(existing);
  if (cur.id !== next.id) {
    throw new RangeError(`Cannot merge timeline entries with different ids ("${cur.id}" vs "${next.id}")`);
  }
  if (isTerminalEntry(cur) && (next.kind === "tool_running" || next.status === "running")) {
    return cur;
  }
  if (cur.kind === "tool_error" && next.kind === "tool_ok") {
    return cur;
  }
  if (cur.updateSeq !== undefined) {
    // Reject unsequenced fallback or stale lower sequence once sequenced updates have begun.
    if (next.updateSeq === undefined || next.updateSeq < cur.updateSeq) {
      return cur;
    }
    // Same-sequence replay must never mutate already-terminal facts.
    if (isTerminalEntry(cur) && next.updateSeq === cur.updateSeq) {
      return cur;
    }
  } else if (isTerminalEntry(cur)) {
    // Unsequenced terminal entry may receive its first sequenced frame or escalate to `runtime` error;
    // reject unsequenced non-escalating terminal overwrites.
    const isRuntimeEscalation = next.errorScope === "runtime" && cur.errorScope !== "runtime";
    if (next.updateSeq === undefined && !isRuntimeEscalation) {
      return cur;
    }
  }
  const merged: Record<string, unknown> = { ...cur };
  for (const [key, value] of Object.entries(next as unknown as Record<string, unknown>)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  // If the incoming frame carried invalid/contradictory truncation telemetry, clear stale bytes
  // instead of inheriting outdated counts from an earlier running frame.
  if (incomingBytesInvalid) {
    delete merged["rawBytes"];
    delete merged["shownBytes"];
  }
  // Fail-closed: a runtime-level error can NEVER downgrade into `tool_recovered`.
  if (cur.errorScope === "runtime") {
    merged["errorScope"] = "runtime";
  }
  return normalizeEntry(merged as unknown as TimelineEntry);
}

export interface TimelineEntryRow {
  readonly kind: "entry";
  readonly id: string;
  readonly entry: TimelineEntry;
  readonly defaultExpanded: boolean;
  readonly truncationNotice?: string;
}

export interface ExplorationGroupRow {
  readonly kind: "exploration_group";
  /** Stable ID derived from the first entry's ID so streaming appends preserve expansion state. */
  readonly id: string;
  readonly turnId: string;
  readonly entries: readonly TimelineEntry[];
  readonly summary: string;
  readonly truncatedCount: number;
  readonly rawBytesUnknownCount: number;
  readonly defaultExpanded: boolean;
}

export type TimelineRow = TimelineEntryRow | ExplorationGroupRow;

function isGroupableReadOnly(entry: TimelineEntry): boolean {
  return (
    !isL0AlwaysVisibleEntry(entry) &&
    entry.kind === "tool_ok" &&
    entry.status === "ok" &&
    entry.pending !== true &&
    entry.sideEffect === "read_only" &&
    typeof entry.turnId === "string" &&
    entry.turnId.trim().length > 0
  );
}

function buildTruncationNotice(entry: TimelineEntry): string | undefined {
  if (!entry.truncated) return undefined;
  if (entry.rawBytes === undefined) {
    return "Output truncated (original size unknown)";
  }
  if (entry.shownBytes !== undefined) {
    return `Output truncated (showing ${entry.shownBytes} of ${entry.rawBytes} UTF-8 bytes)`;
  }
  return `Output truncated (original size ${entry.rawBytes} UTF-8 bytes)`;
}

function isL0AlwaysVisibleEntry(entry: TimelineEntry): boolean {
  if (entry.kind === "tool_running") return true;
  if (entry.kind === "request" && entry.pending !== false) return true;
  if (entry.errorScope === "runtime") return true;
  if ((entry.kind === "tool_error" || entry.status === "error") && entry.errorScope !== "tool_recovered") {
    return true;
  }
  return false;
}

/**
 * Projects raw timeline entries in strict pipeline order:
 *   Authoritative Snapshot -> Normalize -> Fail-Closed Grouping -> Disclosure Policy.
 *
 * Grouping ALWAYS precedes disclosure filtering so `read A -> write B -> read C` or
 * `read A -> resolved request -> read C` can NEVER collapse across hidden boundaries.
 */
export function projectTimeline(
  entries: readonly TimelineEntry[],
  options: {
    readonly level: DisclosureLevel;
    readonly expandedGroupIds?: ReadonlySet<string>;
  }
): readonly TimelineRow[] {
  const normalized = entries.map(normalizeEntry);
  const grouped: TimelineRow[] = [];
  let buffer: TimelineEntry[] = [];

  const flushBuffer = (): void => {
    if (buffer.length === 0) return;
    if (buffer.length === 1) {
      const single = buffer[0]!;
      grouped.push({
        kind: "entry",
        id: single.id,
        entry: single,
        defaultExpanded: options.expandedGroupIds?.has(single.id) ?? options.level === "show_all",
        truncationNotice: buildTruncationNotice(single),
      });
    } else {
      const first = buffer[0]!;
      const groupId = `grp:${first.id}`;
      let truncatedCount = 0;
      let rawBytesUnknownCount = 0;
      for (const item of buffer) {
        if (item.truncated) {
          truncatedCount += 1;
          if (item.rawBytes === undefined) rawBytesUnknownCount += 1;
        }
      }
      const truncSuffix =
        truncatedCount > 0
          ? rawBytesUnknownCount > 0
            ? ` (${truncatedCount} truncated, original size unknown)`
            : ` (${truncatedCount} truncated)`
          : "";
      grouped.push({
        kind: "exploration_group",
        id: groupId,
        turnId: first.turnId!,
        entries: [...buffer],
        summary: `Explored ${buffer.length} read-only steps${truncSuffix}`,
        truncatedCount,
        rawBytesUnknownCount,
        defaultExpanded: options.expandedGroupIds?.has(groupId) ?? false,
      });
    }
    buffer = [];
  };

  for (const entry of normalized) {
    if (isGroupableReadOnly(entry)) {
      if (buffer.length > 0 && buffer[0]!.turnId !== entry.turnId) {
        flushBuffer();
      }
      buffer.push(entry);
      continue;
    }
    flushBuffer();
    const isLiveThinking = entry.kind === "thinking" && entry.status === "running";
    const defaultExpanded =
      options.expandedGroupIds?.has(entry.id) ??
      (entry.kind === "thinking"
        ? isLiveThinking
        : entry.kind === "tool_ok"
          ? options.level === "show_all"
          : true);
    grouped.push({
      kind: "entry",
      id: entry.id,
      entry,
      defaultExpanded,
      truncationNotice: buildTruncationNotice(entry),
    });
  }
  flushBuffer();

  // Stage 3: Apply disclosure policy AFTER grouping while preserving L0 floor & truncation honesty.
  return grouped.filter((row) => {
    if (row.kind === "exploration_group") {
      if (options.level === "zen") return false;
      if (options.expandedGroupIds?.has(row.id)) return true;
      if (options.level === "show_all") return true;
      if (options.level === "hide_successful" && row.truncatedCount > 0) return true;
      return false;
    }
    const e = row.entry;
    if (isL0AlwaysVisibleEntry(e)) return true;
    if (options.level === "show_all") return true;
    if (options.level === "hide_successful") {
      if (options.expandedGroupIds?.has(row.id)) return true;
      if (e.kind === "tool_ok") {
        // Keep non-read-only writes/unknown sideEffects and any truncated read warnings visible.
        return e.sideEffect !== "read_only" || e.truncated === true;
      }
      return true;
    }
    if (options.level === "hide_all") {
      if (options.expandedGroupIds?.has(row.id)) return true;
      return e.kind === "message" || e.kind === "status";
    }
    // `zen`: keep ONLY messages + L0 (running tools / pending requests / non-recovered errors).
    return e.kind === "message";
  });
}

export interface ApprovalPolicyFacts {
  readonly targetResource: string;
  readonly consequence: ConsequenceLevel;
  readonly policyReason: string;
}

export interface ApprovalCardView {
  readonly requestId: string;
  readonly actionTitle: string;
  readonly toolName: string;
  readonly targetResource: string;
  readonly consequence: ConsequenceLevel;
  readonly policyReason: string;
  readonly argsHash: string;
  readonly expectedStateHash: string;
  readonly canonicalArgsPreview: string;
  readonly totalArgsBytes: number;
  readonly argsTruncated: boolean;
  readonly omittedChars: number;
  readonly isExpired: boolean;
  readonly remainingMs: number;
  readonly allowedScopes: readonly ApprovalScope[];
  readonly primaryActions: readonly ("decline" | "approve")[];
  readonly secondaryActions: readonly string[];
  readonly canApprove: boolean;
  readonly disabledReason?: string;
  readonly requiresFullReviewBeforeApprove: boolean;
  /** Strictly isolated, sanitized plain-text model annotation (NEVER overwrites authoritative fields). */
  readonly untrustedNote?: string;
}

/**
 * Deterministic approval card projection:
 * - Authoritative fields come ONLY from the frozen request & control-plane policy facts.
 * - Uses head+tail middle truncation so malicious payloads at the tail (e.g. `| sh`) stay visible.
 * - Escapes control/BiDi chars visibly in raw args; strips ANSI/C0/C1/BiDi from `untrustedNote`.
 * - Matches `InteractionRequestStore` TTL boundary (`now > expiresAt`, NOT `>=`).
 */
export function projectApprovalCard(
  req: ApprovalInteractionRequest,
  now: number,
  options?: {
    readonly policyFacts?: Partial<ApprovalPolicyFacts>;
    readonly isCapabilityRevoked?: boolean;
    readonly allowAlwaysScope?: boolean;
    readonly maxPreviewChars?: number;
    readonly tailChars?: number;
    readonly fullArgsReviewed?: boolean;
    readonly untrustedModelNote?: string;
  }
): ApprovalCardView {
  assertFiniteTimestamp(now, "now");
  assertFiniteTimestamp(req.expiresAt, "req.expiresAt");
  assertFiniteJsonNumbers(req.arguments, "req.arguments");
  // Fail-closed: `req.irreversible === true` can NEVER be downgraded by optional metadata.
  const consequence: ConsequenceLevel = req.irreversible
    ? "irreversible"
    : (req.consequence ?? options?.policyFacts?.consequence ?? "external_compensable");
  const isIrreversible = req.irreversible || consequence === "irreversible";
  const targetResource = escapeInvisibleVisibly(
    req.targetResource ?? options?.policyFacts?.targetResource ?? "unspecified"
  );
  const policyReason = escapeInvisibleVisibly(
    req.policyReason ??
      options?.policyFacts?.policyReason ??
      (isIrreversible ? "irreversible_action_requires_human_approval" : "policy_approval_required")
  );

  const rawCanonical = canonicalJsonStringify(req.arguments);
  const totalArgsBytes = Buffer.byteLength(rawCanonical, "utf8");
  const escapedArgs = escapeInvisibleVisibly(rawCanonical);
  const rawMaxPreview =
    options?.maxPreviewChars !== undefined && Number.isFinite(options.maxPreviewChars)
      ? options.maxPreviewChars
      : 4_000;
  const maxPreviewChars = Math.max(32, Math.floor(rawMaxPreview));
  const chars = Array.from(escapedArgs);

  let canonicalArgsPreview = escapedArgs;
  let argsTruncated = false;
  let omittedChars = 0;
  if (chars.length > maxPreviewChars) {
    argsTruncated = true;
    const rawTail =
      options?.tailChars !== undefined && Number.isFinite(options.tailChars)
        ? options.tailChars
        : Math.floor(maxPreviewChars * 0.25);
    const requestedTail = Math.max(12, Math.floor(rawTail));
    const tailLen = Math.min(requestedTail, Math.floor(maxPreviewChars / 2));
    const headLen = Math.max(12, maxPreviewChars - tailLen);
    omittedChars = Math.max(0, chars.length - headLen - tailLen);
    const head = chars.slice(0, headLen).join("");
    const tail = chars.slice(chars.length - tailLen).join("");
    canonicalArgsPreview = `${head}\n... [${omittedChars} chars omitted in middle; ends with:] ...\n${tail}`;
  }

  // Exact TTL parity with `InteractionRequestStore`: expired ONLY when `now > expiresAt`.
  const isExpired = now > req.expiresAt;
  const remainingMs = Math.max(0, req.expiresAt - now);

  const allowedScopes: ApprovalScope[] = isIrreversible
    ? ["once"]
    : options?.allowAlwaysScope
      ? ["once", "session", "always"]
      : ["once", "session"];

  const requiresFullReviewBeforeApprove =
    argsTruncated &&
    (consequence === "irreversible" || consequence === "external_compensable") &&
    options?.fullArgsReviewed !== true;

  let disabledReason: string | undefined;
  if (req.status !== "pending") {
    disabledReason = `already_${req.status}`;
  } else if (isExpired) {
    disabledReason = "request_expired";
  } else if (req.responseCapability === "not_resumable") {
    disabledReason = "not_resumable";
  } else if (options?.isCapabilityRevoked) {
    disabledReason = "capability_revoked";
  } else if (requiresFullReviewBeforeApprove) {
    disabledReason = "requires_full_args_review";
  }

  const secondaryActions: string[] = ["cancel"];
  if (allowedScopes.includes("session")) secondaryActions.push("allow_session");
  if (allowedScopes.includes("always")) secondaryActions.push("always_allow");

  let untrustedNote: string | undefined;
  if (options?.untrustedModelNote !== undefined) {
    const cleaned = stripUnsafeProseControls(options.untrustedModelNote);
    if (cleaned.length > 0) {
      const sliced = sliceCodePoints(cleaned, 300);
      untrustedNote = sliced.truncated ? `${sliced.text}...` : sliced.text;
    }
  }

  return Object.freeze({
    requestId: req.id,
    actionTitle: `Approve ${escapeInvisibleVisibly(req.toolName)}`,
    toolName: req.toolName,
    targetResource,
    consequence,
    policyReason,
    argsHash: req.argsHash,
    expectedStateHash: req.expectedStateHash,
    canonicalArgsPreview,
    totalArgsBytes,
    argsTruncated,
    omittedChars,
    isExpired,
    remainingMs,
    allowedScopes,
    primaryActions: ["decline", "approve"] as const,
    secondaryActions,
    canApprove: disabledReason === undefined,
    disabledReason,
    requiresFullReviewBeforeApprove,
    untrustedNote,
  });
}

export interface ArtifactChange {
  readonly path: string;
  readonly changeType: "added" | "modified" | "deleted";
}

export interface VerificationEvidence {
  readonly checkName: string;
  readonly status: "passed" | "failed" | "skipped" | "timed_out";
  readonly verifiedRevision: number;
  /** Optional monotonic execution sequence within the same revision (breaks out-of-order rerun ties). */
  readonly runSeq?: number;
  readonly detail?: string;
}

const EVIDENCE_FAILURE_PRECEDENCE: Readonly<Record<VerificationEvidence["status"], number>> = {
  passed: 0,
  skipped: 1,
  timed_out: 2,
  failed: 3,
};

export interface VerificationGap {
  readonly checkName: string;
  readonly reason: "not_run" | "stale_revision" | "failed" | "skipped" | "timed_out";
  readonly recordedRevision?: number;
}

export interface DeliverySummary {
  readonly artifactRevision: number;
  readonly scopeStatus: "all_verified" | "partial_or_failed" | "unknown_scope";
  readonly netChanges: readonly ArtifactChange[];
  readonly verified: readonly VerificationEvidence[];
  readonly unverified: readonly VerificationGap[];
  readonly untrustedNote?: string;
}

/**
 * Deterministic delivery summary projection (book extension):
 * - Computes net file changes from baseline vs final snapshots (create+delete = 0 net change).
 * - Admits ONLY passing evidence bound to `currentArtifactRevision`; older passes become `stale_revision`.
 * - Empty `expectedChecks` yields `"unknown_scope"`, NEVER falsely claiming `"all_verified"`.
 * - Model prose lives in isolated `untrustedNote` and can NEVER manufacture verification evidence.
 */
export function projectDeliverySummary(input: {
  readonly currentArtifactRevision: number;
  readonly baselineFiles: Readonly<Record<string, string>>;
  readonly finalFiles: Readonly<Record<string, string>>;
  readonly expectedChecks: readonly string[];
  readonly evidence: readonly VerificationEvidence[];
  readonly untrustedModelNote?: string;
}): DeliverySummary {
  if (!Number.isInteger(input.currentArtifactRevision) || input.currentArtifactRevision < 0) {
    throw new RangeError("currentArtifactRevision must be a non-negative integer");
  }

  const allPaths = new Set<string>([
    ...Object.keys(input.baselineFiles),
    ...Object.keys(input.finalFiles),
  ]);
  const netChanges: ArtifactChange[] = [];
  for (const filePath of [...allPaths].sort(compareCodePoint)) {
    const inBase = Object.hasOwn(input.baselineFiles, filePath);
    const inFinal = Object.hasOwn(input.finalFiles, filePath);
    if (!inBase && inFinal) {
      netChanges.push({ path: filePath, changeType: "added" });
    } else if (inBase && !inFinal) {
      netChanges.push({ path: filePath, changeType: "deleted" });
    } else if (inBase && inFinal && input.baselineFiles[filePath] !== input.finalFiles[filePath]) {
      netChanges.push({ path: filePath, changeType: "modified" });
    }
  }

  // Commutative, order-independent reduction per checkName:
  // Track the highest revision's latest sequenced run AND worst unsequenced record separately so
  // mixed sequenced + unsequenced failures can NEVER disappear under any permutation.
  interface CheckAccumulator {
    highestRevision: number;
    bestSequenced?: VerificationEvidence;
    worstUnsequenced?: VerificationEvidence;
  }
  const accByCheck = new Map<string, CheckAccumulator>();
  for (const ev of input.evidence) {
    assertNonNegativeSafeInt(ev.verifiedRevision, `evidence(${ev.checkName}).verifiedRevision`);
    if (ev.runSeq !== undefined) {
      assertNonNegativeSafeInt(ev.runSeq, `evidence(${ev.checkName}).runSeq`);
    }
    let acc = accByCheck.get(ev.checkName);
    if (!acc || ev.verifiedRevision > acc.highestRevision) {
      acc = { highestRevision: ev.verifiedRevision };
      accByCheck.set(ev.checkName, acc);
    } else if (ev.verifiedRevision < acc.highestRevision) {
      continue;
    }
    if (ev.runSeq !== undefined) {
      if (
        !acc.bestSequenced ||
        ev.runSeq > acc.bestSequenced.runSeq! ||
        (ev.runSeq === acc.bestSequenced.runSeq &&
          EVIDENCE_FAILURE_PRECEDENCE[ev.status] > EVIDENCE_FAILURE_PRECEDENCE[acc.bestSequenced.status])
      ) {
        acc.bestSequenced = ev;
      }
    } else if (
      !acc.worstUnsequenced ||
      EVIDENCE_FAILURE_PRECEDENCE[ev.status] > EVIDENCE_FAILURE_PRECEDENCE[acc.worstUnsequenced.status]
    ) {
      acc.worstUnsequenced = ev;
    }
  }

  const latestByCheck = new Map<string, VerificationEvidence>();
  for (const [checkName, acc] of accByCheck.entries()) {
    if (acc.worstUnsequenced && acc.worstUnsequenced.status !== "passed") {
      if (
        acc.bestSequenced &&
        EVIDENCE_FAILURE_PRECEDENCE[acc.bestSequenced.status] >
          EVIDENCE_FAILURE_PRECEDENCE[acc.worstUnsequenced.status]
      ) {
        latestByCheck.set(checkName, acc.bestSequenced);
      } else {
        latestByCheck.set(checkName, acc.worstUnsequenced);
      }
    } else if (acc.bestSequenced) {
      latestByCheck.set(checkName, acc.bestSequenced);
    } else if (acc.worstUnsequenced) {
      latestByCheck.set(checkName, acc.worstUnsequenced);
    }
  }

  const verified: VerificationEvidence[] = [];
  const unverified: VerificationGap[] = [];
  const seenChecks = new Set<string>();

  for (const checkName of input.expectedChecks) {
    if (seenChecks.has(checkName)) continue;
    seenChecks.add(checkName);
    const ev = latestByCheck.get(checkName);
    if (!ev) {
      unverified.push({ checkName, reason: "not_run" });
    } else if (ev.verifiedRevision !== input.currentArtifactRevision) {
      unverified.push({ checkName, reason: "stale_revision", recordedRevision: ev.verifiedRevision });
    } else if (ev.status !== "passed") {
      unverified.push({ checkName, reason: ev.status, recordedRevision: ev.verifiedRevision });
    } else {
      verified.push({ ...ev });
    }
  }

  // Surface any extra failed/stale evidence not listed in expectedChecks so failures are never hidden.
  for (const [checkName, ev] of latestByCheck.entries()) {
    if (seenChecks.has(checkName)) continue;
    if (ev.status !== "passed") {
      unverified.push({ checkName, reason: ev.status, recordedRevision: ev.verifiedRevision });
    } else if (ev.verifiedRevision !== input.currentArtifactRevision) {
      unverified.push({ checkName, reason: "stale_revision", recordedRevision: ev.verifiedRevision });
    } else {
      verified.push({ ...ev });
    }
  }

  const hasKnownFailure = unverified.some((g) => g.reason === "failed" || g.reason === "timed_out");
  const scopeStatus: DeliverySummary["scopeStatus"] =
    input.expectedChecks.length === 0
      ? hasKnownFailure
        ? "partial_or_failed"
        : "unknown_scope"
      : unverified.length === 0
        ? "all_verified"
        : "partial_or_failed";

  let untrustedNote: string | undefined;
  if (input.untrustedModelNote !== undefined) {
    const cleaned = stripUnsafeProseControls(input.untrustedModelNote);
    if (cleaned.length > 0) {
      untrustedNote = sliceCodePoints(cleaned, 300).text;
    }
  }

  return Object.freeze({
    artifactRevision: input.currentArtifactRevision,
    scopeStatus,
    netChanges,
    verified,
    unverified,
    untrustedNote,
  });
}

export interface InboxThreadSnapshot {
  readonly threadId: string;
  readonly sessionId: string;
  readonly bucket: InboxBucket;
  readonly hasError: boolean;
  readonly isWorking: boolean;
  /** Monotonic completion revision (avoids local device clock skew for unread state). */
  readonly completedRevision?: number;
  readonly readCursor?: number;
}

export type FolderDotStatus = "attention" | "failed" | "unread" | "working" | "quiet";

export interface InboxBadges {
  readonly pendingApprovalCount: number;
  readonly pendingOtherRequestCount: number;
  readonly blockedThreadCount: number;
  readonly errorCount: number;
  readonly workingCount: number;
  readonly unreadDoneCount: number;
  readonly folderDot: FolderDotStatus;
}

/**
 * Multi-thread sidebar & topbar badge aggregation:
 * - Evaluates ALL buckets (including `snoozed` & `settled`) so pending requests/errors surface immediately.
 * - Deduplicates requests across parent/child threads by `(sessionId, requestId)`.
 * - Excludes expired (`now > expiresAt`) and non-pending requests from pending counts; routes
 *   `delivery_failed` into `errorCount`.
 * - Counts error and pending approval simultaneously on the same thread, and excludes blocked/errored
 *   threads from healthy `workingCount`.
 */
// Follows exact legal transition order of InteractionRequestStore:
// pending -> answered -> delivery_failed -> delivered -> executed (or terminal decline/cancel/expire/supersede).
const REQUEST_STATUS_RANK: Readonly<Record<InteractionRequest["status"], number>> = {
  pending: 0,
  answered: 1,
  delivery_failed: 2,
  delivered: 3,
  declined: 4,
  cancelled: 4,
  expired: 4,
  superseded: 4,
  executed: 5,
};

export function projectInboxBadges(
  threads: readonly InboxThreadSnapshot[],
  requests: readonly InteractionRequest[],
  now: number
): InboxBadges {
  assertFiniteTimestamp(now, "now");

  // Deduplicate requests across parent/child views by unambiguous `[sessionId, requestId]` tuple.
  const uniqueRequests = new Map<string, InteractionRequest>();
  for (const req of requests) {
    const key = JSON.stringify([req.sessionId, req.id]);
    const prev = uniqueRequests.get(key);
    if (!prev || REQUEST_STATUS_RANK[req.status] >= REQUEST_STATUS_RANK[prev.status]) {
      uniqueRequests.set(key, req);
    }
  }

  let pendingApprovalCount = 0;
  let pendingOtherRequestCount = 0;
  const pendingBySession = new Map<string, number>();
  const deliveryFailedBySession = new Map<string, number>();

  for (const req of uniqueRequests.values()) {
    assertFiniteTimestamp(req.expiresAt, `request(${req.id}).expiresAt`);
    if (req.status === "pending" && now <= req.expiresAt) {
      if (req.kind === "approval") {
        pendingApprovalCount += 1;
      } else {
        pendingOtherRequestCount += 1;
      }
      pendingBySession.set(req.sessionId, (pendingBySession.get(req.sessionId) ?? 0) + 1);
    } else if (req.status === "delivery_failed") {
      deliveryFailedBySession.set(
        req.sessionId,
        (deliveryFailedBySession.get(req.sessionId) ?? 0) + 1
      );
    }
  }

  // Deduplicate threads by threadId while preserving monotonic max `readCursor` & `completedRevision`.
  const uniqueThreads = new Map<string, InboxThreadSnapshot>();
  for (const t of threads) {
    if (t.completedRevision !== undefined) {
      assertNonNegativeSafeInt(t.completedRevision, `thread(${t.threadId}).completedRevision`);
    }
    if (t.readCursor !== undefined) {
      assertNonNegativeSafeInt(t.readCursor, `thread(${t.threadId}).readCursor`);
    }
    const prev = uniqueThreads.get(t.threadId);
    if (!prev) {
      uniqueThreads.set(t.threadId, t);
    } else {
      const mergedCompleted =
        prev.completedRevision !== undefined && t.completedRevision !== undefined
          ? Math.max(prev.completedRevision, t.completedRevision)
          : (t.completedRevision ?? prev.completedRevision);
      const mergedCursor =
        prev.readCursor !== undefined && t.readCursor !== undefined
          ? Math.max(prev.readCursor, t.readCursor)
          : (t.readCursor ?? prev.readCursor);
      uniqueThreads.set(t.threadId, {
        ...t,
        completedRevision: mergedCompleted,
        readCursor: mergedCursor,
      });
    }
  }

  let blockedThreadCount = 0;
  let errorCount = 0;
  let workingCount = 0;
  let unreadDoneCount = 0;
  const seenSessions = new Set<string>();

  for (const t of uniqueThreads.values()) {
    seenSessions.add(t.sessionId);
    const hasPending = (pendingBySession.get(t.sessionId) ?? 0) > 0;
    const hasError = t.hasError || (deliveryFailedBySession.get(t.sessionId) ?? 0) > 0;

    if (hasPending) blockedThreadCount += 1;
    if (hasError) errorCount += 1;
    if (t.isWorking && !hasPending && !hasError) workingCount += 1;
    if (
      !t.isWorking &&
      !hasPending &&
      !hasError &&
      t.completedRevision !== undefined &&
      Number.isInteger(t.completedRevision) &&
      t.completedRevision >= 1 &&
      (t.readCursor === undefined ||
        (Number.isInteger(t.readCursor) && t.completedRevision > t.readCursor))
    ) {
      unreadDoneCount += 1;
    }
  }

  // Never drop orphan `delivery_failed` requests whose sessionId is absent from thread snapshots.
  for (const sessionId of deliveryFailedBySession.keys()) {
    if (!seenSessions.has(sessionId)) {
      errorCount += 1;
    }
  }

  const folderDot: FolderDotStatus =
    pendingApprovalCount > 0 || pendingOtherRequestCount > 0
      ? "attention"
      : errorCount > 0
        ? "failed"
        : unreadDoneCount > 0
          ? "unread"
          : workingCount > 0
            ? "working"
            : "quiet";

  return Object.freeze({
    pendingApprovalCount,
    pendingOtherRequestCount,
    blockedThreadCount,
    errorCount,
    workingCount,
    unreadDoneCount,
    folderDot,
  });
}
