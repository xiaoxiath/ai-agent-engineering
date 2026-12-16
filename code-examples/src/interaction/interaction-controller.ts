import { createHash, randomUUID } from "node:crypto";
import type { HarnessHooks } from "../core/hooks.js";
import {
  createApprovalGrant,
  fingerprintToolInvocation,
  type ApprovalGrant,
} from "../security/policy-engine.js";
import type {
  ApprovalInteractionRequest,
  ApprovalScope,
  BlockedKind,
  CommandReceipt,
  ConsequenceLevel,
  InteractionFactEvent,
  InteractionRequest,
  QuestionInteractionRequest,
  ResponseCapability,
  RunStatusProjection,
  SecretInteractionRequest,
  TakeoverInteractionRequest,
} from "./contracts.js";

function assertFiniteTimestamp(value: number, name: string): void {
  if (!Number.isFinite(value)) {
    throw new RangeError(`${name} must be a finite number`);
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

function assertPositiveFiniteMs(value: number, name: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number`);
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

function sanitizeSingleLineSummary(text: string, fallback: string): string {
  const firstLine = text.split(/[\r\n\u0085\u2028\u2029]/, 1)[0] ?? "";
  // Strip ALL Unicode control characters (ASCII C0, DEL, and C1 such as U+0085/U+009B).
  const cleaned = firstLine.replace(/\p{Cc}/gu, "").trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

function hashPayload(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export interface QueuedUserInput {
  readonly commandId: string;
  readonly channel: "steer" | "follow_up";
  readonly text: string;
  readonly revision: number;
  readonly status: "queued" | "consumed" | "cancelled";
}

/**
 * Command-identified steering & follow-up queue with revision-safe editing.
 * Distinguishes identical retries (same commandId + same payload) from ID conflicts
 * (same commandId + different payload) and intentional duplicates (new commandId).
 */
export class InteractionCommandQueue {
  private readonly items: QueuedUserInput[] = [];
  private readonly seenCommands = new Map<
    string,
    { readonly receipt: CommandReceipt; readonly fingerprint: string }
  >();
  private revision = 0;

  enqueue(
    commandId: string,
    channel: "steer" | "follow_up",
    text: string,
    now: number
  ): { readonly receipt: CommandReceipt; readonly item?: QueuedUserInput } {
    assertFiniteTimestamp(now, "now");
    const fingerprint = hashPayload({ op: "enqueue", channel, text });
    const existing = this.seenCommands.get(commandId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return {
          receipt: {
            commandId,
            accepted: false,
            status: "rejected",
            reason: "command_id_conflict",
            revision: this.revision,
            recordedAt: now,
          },
        };
      }
      const found = this.items.find((i) => i.commandId === commandId)!;
      return {
        receipt: { ...existing.receipt, status: "duplicate" },
        item: { ...found },
      };
    }
    this.revision += 1;
    const item: QueuedUserInput = {
      commandId,
      channel,
      text,
      revision: this.revision,
      status: "queued",
    };
    this.items.push(item);
    const receipt: CommandReceipt = {
      commandId,
      accepted: true,
      status: "applied",
      revision: this.revision,
      recordedAt: now,
    };
    this.seenCommands.set(commandId, { receipt, fingerprint });
    return { receipt, item: { ...item } };
  }

  editQueued(
    commandId: string,
    expectedRevision: number,
    newText: string
  ):
    | { readonly ok: true; readonly item: QueuedUserInput }
    | { readonly ok: false; readonly reason: "not_found" | "already_consumed" | "revision_conflict"; readonly preservedDraft: string } {
    const idx = this.items.findIndex((i) => i.commandId === commandId);
    if (idx < 0) {
      return { ok: false, reason: "not_found", preservedDraft: newText };
    }
    const current = this.items[idx]!;
    if (current.status !== "queued") {
      return { ok: false, reason: "already_consumed", preservedDraft: newText };
    }
    if (current.revision !== expectedRevision) {
      return { ok: false, reason: "revision_conflict", preservedDraft: newText };
    }
    this.revision += 1;
    const updated: QueuedUserInput = {
      ...current,
      text: newText,
      revision: this.revision,
    };
    this.items[idx] = updated;
    return { ok: true, item: { ...updated } };
  }

  consumeNext(channel: "steer" | "follow_up"): QueuedUserInput | null {
    const idx = this.items.findIndex((i) => i.channel === channel && i.status === "queued");
    if (idx < 0) return null;
    const item = this.items[idx]!;
    const consumed: QueuedUserInput = { ...item, status: "consumed" };
    this.items[idx] = consumed;
    return { ...consumed };
  }

  listQueued(channel?: "steer" | "follow_up"): readonly QueuedUserInput[] {
    return this.items
      .filter((i) => i.status === "queued" && (channel === undefined || i.channel === channel))
      .map((i) => ({ ...i }));
  }
}

export interface SecretVaultEntry {
  readonly ref: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly expiresAt: number;
  consumed: boolean;
  value: string;
}

/**
 * Out-of-band secret vault: values are stored behind single-use opaque SecretRefs
 * bound to (sessionId, requestId, expiresAt) and actively purged on expiry, cancel, or delivery failure.
 */
export class OutOfBandSecretVault {
  private readonly entries = new Map<string, SecretVaultEntry>();

  store(sessionId: string, requestId: string, secretValue: string, expiresAt: number, now: number): string {
    this.purgeExpired(now);
    const ref = `sec_${randomUUID()}`;
    this.entries.set(ref, {
      ref,
      sessionId,
      requestId,
      expiresAt,
      consumed: false,
      value: secretValue,
    });
    return ref;
  }

  purgeExpired(now: number): number {
    let purged = 0;
    for (const [ref, entry] of this.entries.entries()) {
      if (now > entry.expiresAt) {
        entry.value = "";
        this.entries.delete(ref);
        purged += 1;
      }
    }
    return purged;
  }

  revokeByRequest(requestId: string): number {
    let revoked = 0;
    for (const [ref, entry] of this.entries.entries()) {
      if (entry.requestId === requestId) {
        entry.value = "";
        this.entries.delete(ref);
        revoked += 1;
      }
    }
    return revoked;
  }

  size(): number {
    return this.entries.size;
  }

  consumeOnce(
    ref: string,
    sessionId: string,
    requestId: string,
    now: number
  ): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly reason: string } {
    assertFiniteTimestamp(now, "now");
    const entry = this.entries.get(ref);
    if (!entry || entry.sessionId !== sessionId || entry.requestId !== requestId) {
      this.purgeExpired(now);
      return { ok: false, reason: "invalid_ref" };
    }
    if (entry.consumed) {
      this.entries.delete(ref);
      return { ok: false, reason: "ref_unavailable" };
    }
    if (now > entry.expiresAt) {
      entry.value = "";
      this.entries.delete(ref);
      this.purgeExpired(now);
      return { ok: false, reason: "ref_expired" };
    }
    entry.consumed = true;
    const value = entry.value;
    entry.value = "";
    this.entries.delete(ref);
    this.purgeExpired(now);
    return { ok: true, value };
  }
}

export interface ResolveApprovalResult {
  readonly receipt: CommandReceipt;
  readonly request?: ApprovalInteractionRequest;
  readonly grant?: ApprovalGrant;
}

export interface ResolveQuestionResult {
  readonly receipt: CommandReceipt;
  readonly request?: QuestionInteractionRequest;
  /** Explicitly never present — answering a business question NEVER mints an ApprovalGrant. */
  readonly grant?: undefined;
}

interface TrackedGrant {
  readonly requestId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly argsHash: string;
  readonly expiresAt: number;
  readonly grant: ApprovalGrant;
  revoked: boolean;
  suspendedForDelivery: boolean;
  /** Atomic in-flight execution claim so two hooks/loops can NEVER execute one approval twice. */
  claimedForExecution: boolean;
  consumed: boolean;
}

const REQUEST_PRIORITY: Record<InteractionRequest["kind"], number> = {
  approval: 0,
  secret: 1,
  takeover: 2,
  question: 3,
};

/**
 * Control-plane store for first-class blocking InteractionRequests.
 * Enforces immutable argument snapshots, atomic single-winner resolution,
 * commandId payload conflict detection, active grant revocation, and strict secret isolation.
 */
export class InteractionRequestStore {
  private readonly requests = new Map<string, InteractionRequest>();
  private readonly requestCreationFingerprints = new Map<string, string>();
  private readonly commandReceipts = new Map<
    string,
    { readonly receipt: CommandReceipt; readonly fingerprint: string }
  >();
  private readonly trackedGrants = new Map<string, TrackedGrant>();
  private readonly events: InteractionFactEvent[] = [];
  private readonly revokedCapabilities = new Set<string>();
  private readonly cancelledRuns = new Set<string>();
  private readonly secretVault = new OutOfBandSecretVault();
  private seq = 0;

  private emit(
    type: InteractionFactEvent["type"],
    sessionId: string,
    now: number,
    detail: Record<string, unknown>
  ): void {
    this.seq += 1;
    this.events.push({ seq: this.seq, type, sessionId, timestamp: now, detail });
  }

  getEvents(): readonly InteractionFactEvent[] {
    return structuredClone(this.events);
  }

  getRequest(requestId: string): InteractionRequest | undefined {
    const req = this.requests.get(requestId);
    return req ? structuredClone(req) : undefined;
  }

  secretVaultSize(): number {
    return this.secretVault.size();
  }

  listPending(sessionId?: string, now?: number): readonly InteractionRequest[] {
    if (now !== undefined) {
      assertFiniteTimestamp(now, "now");
      this.secretVault.purgeExpired(now);
    }
    return [...this.requests.values()]
      .filter(
        (r) =>
          r.status === "pending" &&
          (sessionId === undefined || r.sessionId === sessionId) &&
          (now === undefined || now <= r.expiresAt)
      )
      .sort((a, b) => REQUEST_PRIORITY[a.kind] - REQUEST_PRIORITY[b.kind] || a.createdAt - b.createdAt)
      .map((r) => structuredClone(r));
  }

  revokeCapability(sessionId: string, capability: string, reason: string, now: number): void {
    assertFiniteTimestamp(now, "now");
    this.revokedCapabilities.add(`${sessionId}:${capability}`);
    for (const tracked of this.trackedGrants.values()) {
      if (tracked.sessionId === sessionId && tracked.toolName === capability && !tracked.consumed) {
        tracked.revoked = true;
      }
    }
    this.emit("capability_revoked", sessionId, now, { capability, reason });
  }

  isCapabilityRevoked(sessionId: string, capability: string): boolean {
    return this.revokedCapabilities.has(`${sessionId}:${capability}`);
  }

  /**
   * Checks whether an approved grant is still eligible to START execution
   * (enforcing post-approval capability revocation, run cancellation, delivery failure,
   * expiry, and single-winner execution claim).
   */
  canExecuteApprovedGrant(requestId: string, now: number): boolean {
    assertFiniteTimestamp(now, "now");
    const req = this.requests.get(requestId);
    const tracked = this.trackedGrants.get(requestId);
    if (!req || req.kind !== "approval" || !tracked) return false;
    if (req.status !== "delivered") return false;
    if (this.cancelledRuns.has(req.runId)) return false;
    if (tracked.revoked || tracked.suspendedForDelivery || tracked.claimedForExecution || tracked.consumed) {
      return false;
    }
    if (now > tracked.expiresAt) return false;
    if (this.isCapabilityRevoked(req.sessionId, req.toolName)) return false;
    return true;
  }

  /**
   * Atomically claims an approved grant for execution in the shared control-plane store.
   * Only ONE caller across all hooks/loops can win; subsequent attempts fail closed immediately.
   */
  claimApprovedGrantForExecution(requestId: string, now: number): boolean {
    if (!this.canExecuteApprovedGrant(requestId, now)) return false;
    const tracked = this.trackedGrants.get(requestId)!;
    tracked.claimedForExecution = true;
    return true;
  }

  /**
   * Looks up the latest approval request associated with `(sessionId, callId)` so the execution
   * hook can enforce post-approval revocation, expiry, delivery status, and argument binding.
   */
  findLatestApprovalByCallId(
    sessionId: string,
    callId: string
  ): ApprovalInteractionRequest | undefined {
    let latest: ApprovalInteractionRequest | undefined;
    for (const req of this.requests.values()) {
      if (req.kind === "approval" && req.sessionId === sessionId && req.callId === callId) {
        latest = req;
      }
    }
    return latest ? structuredClone(latest) : undefined;
  }

  private assertUniqueOrIdempotentCreate(
    id: string,
    fingerprint: string
  ): InteractionRequest | null {
    const existing = this.requests.get(id);
    if (!existing) return null;
    if (this.requestCreationFingerprints.get(id) === fingerprint) {
      return structuredClone(existing);
    }
    throw new Error(`Duplicate requestId "${id}" with conflicting payload or scope`);
  }

  createQuestion(params: {
    readonly id: string;
    readonly sessionId: string;
    readonly runId: string;
    readonly title: string;
    readonly prompt: string;
    readonly options?: readonly string[];
    readonly responseCapability: ResponseCapability;
    readonly now: number;
    readonly ttlMs: number;
  }): QuestionInteractionRequest {
    assertFiniteTimestamp(params.now, "now");
    assertPositiveFiniteMs(params.ttlMs, "ttlMs");
    const fingerprint = hashPayload({
      kind: "question",
      sessionId: params.sessionId,
      runId: params.runId,
      title: params.title,
      prompt: params.prompt,
      options: params.options ?? null,
      responseCapability: params.responseCapability,
      ttlMs: params.ttlMs,
    });
    const dup = this.assertUniqueOrIdempotentCreate(params.id, fingerprint);
    if (dup) return dup as QuestionInteractionRequest;

    const req: QuestionInteractionRequest = deepFreeze({
      kind: "question",
      id: params.id,
      sessionId: params.sessionId,
      runId: params.runId,
      title: params.title,
      prompt: params.prompt,
      options: params.options ? [...params.options] : undefined,
      status: "pending",
      responseCapability: params.responseCapability,
      createdAt: params.now,
      expiresAt: params.now + params.ttlMs,
    });
    this.requests.set(req.id, req);
    this.requestCreationFingerprints.set(req.id, fingerprint);
    this.emit("request_created", req.sessionId, params.now, {
      requestId: req.id,
      kind: req.kind,
      title: sanitizeSingleLineSummary(req.title, "question"),
      responseCapability: req.responseCapability,
    });
    return structuredClone(req);
  }

  createApproval(params: {
    readonly id: string;
    readonly sessionId: string;
    readonly runId: string;
    readonly title: string;
    readonly callId: string;
    readonly toolName: string;
    readonly arguments: Record<string, unknown>;
    readonly expectedStateHash: string;
    readonly irreversible: boolean;
    readonly targetResource?: string;
    readonly consequence?: ConsequenceLevel;
    readonly policyReason?: string;
    readonly responseCapability: ResponseCapability;
    readonly now: number;
    readonly ttlMs: number;
  }): ApprovalInteractionRequest {
    assertFiniteTimestamp(params.now, "now");
    assertPositiveFiniteMs(params.ttlMs, "ttlMs");
    assertFiniteJsonNumbers(params.arguments, "arguments");
    // Fail-closed: reconcile `irreversible` and `consequence` identically across Store & UI projection.
    const effectiveIrreversible = params.irreversible || params.consequence === "irreversible";
    const effectiveConsequence: ConsequenceLevel | undefined = effectiveIrreversible
      ? "irreversible"
      : params.consequence;
    // Deep-clone and freeze arguments BEFORE hashing so caller mutations can NEVER diverge argsHash vs grant.
    const frozenArgs = deepFreeze(structuredClone(params.arguments));
    const argsHash = fingerprintToolInvocation(params.toolName, frozenArgs);
    const fingerprint = hashPayload({
      kind: "approval",
      sessionId: params.sessionId,
      runId: params.runId,
      title: params.title,
      callId: params.callId,
      toolName: params.toolName,
      argsHash,
      expectedStateHash: params.expectedStateHash,
      irreversible: effectiveIrreversible,
      targetResource: params.targetResource ?? null,
      consequence: effectiveConsequence ?? null,
      policyReason: params.policyReason ?? null,
      responseCapability: params.responseCapability,
      ttlMs: params.ttlMs,
    });
    const dup = this.assertUniqueOrIdempotentCreate(params.id, fingerprint);
    if (dup) return dup as ApprovalInteractionRequest;

    const req: ApprovalInteractionRequest = deepFreeze({
      kind: "approval",
      id: params.id,
      sessionId: params.sessionId,
      runId: params.runId,
      title: params.title,
      callId: params.callId,
      toolName: params.toolName,
      arguments: frozenArgs,
      argsHash,
      expectedStateHash: params.expectedStateHash,
      irreversible: effectiveIrreversible,
      targetResource: params.targetResource,
      consequence: effectiveConsequence,
      policyReason: params.policyReason,
      status: "pending",
      responseCapability: params.responseCapability,
      createdAt: params.now,
      expiresAt: params.now + params.ttlMs,
    });
    this.requests.set(req.id, req);
    this.requestCreationFingerprints.set(req.id, fingerprint);
    this.emit("request_created", req.sessionId, params.now, {
      requestId: req.id,
      kind: req.kind,
      title: sanitizeSingleLineSummary(req.title, "approval"),
      toolName: req.toolName,
      argsHash,
      irreversible: req.irreversible,
    });
    return structuredClone(req);
  }

  createSecretRequest(params: {
    readonly id: string;
    readonly sessionId: string;
    readonly runId: string;
    readonly title: string;
    readonly purpose: string;
    readonly delivery: "tool_only" | "private_temp_file";
    readonly responseCapability?: ResponseCapability;
    readonly now: number;
    readonly ttlMs: number;
  }): SecretInteractionRequest {
    assertFiniteTimestamp(params.now, "now");
    assertPositiveFiniteMs(params.ttlMs, "ttlMs");
    const responseCapability = params.responseCapability ?? "live";
    const fingerprint = hashPayload({
      kind: "secret",
      sessionId: params.sessionId,
      runId: params.runId,
      title: params.title,
      purpose: params.purpose,
      delivery: params.delivery,
      responseCapability,
      ttlMs: params.ttlMs,
    });
    const dup = this.assertUniqueOrIdempotentCreate(params.id, fingerprint);
    if (dup) return dup as SecretInteractionRequest;

    const req: SecretInteractionRequest = deepFreeze({
      kind: "secret",
      id: params.id,
      sessionId: params.sessionId,
      runId: params.runId,
      title: params.title,
      purpose: params.purpose,
      delivery: params.delivery,
      status: "pending",
      responseCapability,
      createdAt: params.now,
      expiresAt: params.now + params.ttlMs,
    });
    this.requests.set(req.id, req);
    this.requestCreationFingerprints.set(req.id, fingerprint);
    this.emit("request_created", req.sessionId, params.now, {
      requestId: req.id,
      kind: req.kind,
      title: sanitizeSingleLineSummary(req.title, "secret"),
      delivery: req.delivery,
    });
    return structuredClone(req);
  }

  createTakeoverRequest(params: {
    readonly id: string;
    readonly sessionId: string;
    readonly runId: string;
    readonly title: string;
    readonly resourceId: string;
    readonly requiredEpoch: number;
    readonly reason: string;
    readonly now: number;
    readonly ttlMs: number;
  }): TakeoverInteractionRequest {
    assertFiniteTimestamp(params.now, "now");
    assertPositiveFiniteMs(params.ttlMs, "ttlMs");
    const fingerprint = hashPayload({
      kind: "takeover",
      sessionId: params.sessionId,
      runId: params.runId,
      title: params.title,
      resourceId: params.resourceId,
      requiredEpoch: params.requiredEpoch,
      reason: params.reason,
      ttlMs: params.ttlMs,
    });
    const dup = this.assertUniqueOrIdempotentCreate(params.id, fingerprint);
    if (dup) return dup as TakeoverInteractionRequest;

    const req: TakeoverInteractionRequest = deepFreeze({
      kind: "takeover",
      id: params.id,
      sessionId: params.sessionId,
      runId: params.runId,
      title: params.title,
      resourceId: params.resourceId,
      requiredEpoch: params.requiredEpoch,
      reason: params.reason,
      status: "pending",
      responseCapability: "live",
      createdAt: params.now,
      expiresAt: params.now + params.ttlMs,
    });
    this.requests.set(req.id, req);
    this.requestCreationFingerprints.set(req.id, fingerprint);
    this.emit("request_created", req.sessionId, params.now, {
      requestId: req.id,
      kind: req.kind,
      resourceId: req.resourceId,
      requiredEpoch: req.requiredEpoch,
    });
    return structuredClone(req);
  }

  private checkDuplicateCommand(
    commandId: string,
    fingerprint: string,
    now: number
  ): CommandReceipt | null {
    const existing = this.commandReceipts.get(commandId);
    if (!existing) return null;
    if (existing.fingerprint !== fingerprint) {
      return {
        commandId,
        accepted: false,
        status: "rejected",
        reason: "command_id_conflict",
        revision: this.seq,
        recordedAt: now,
      };
    }
    return { ...existing.receipt, status: "duplicate" };
  }

  /**
   * Answers a business question without ever minting an execution ApprovalGrant.
   */
  answerQuestion(params: {
    readonly commandId: string;
    readonly requestId: string;
    readonly value: string;
    readonly actorId: string;
    readonly now: number;
  }): ResolveQuestionResult {
    assertFiniteTimestamp(params.now, "now");
    const cmdFp = hashPayload({
      op: "answerQuestion",
      requestId: params.requestId,
      value: params.value,
      actorId: params.actorId,
    });
    const dup = this.checkDuplicateCommand(params.commandId, cmdFp, params.now);
    if (dup) {
      const existingReq = this.requests.get(params.requestId);
      return {
        receipt: dup,
        request:
          dup.accepted && existingReq?.kind === "question" ? structuredClone(existingReq) : undefined,
        grant: undefined,
      };
    }

    const req = this.requests.get(params.requestId);
    if (!req || req.kind !== "question") {
      return this.reject(params.commandId, cmdFp, "request_not_found", params.now);
    }
    if (req.status !== "pending") {
      return this.reject(params.commandId, cmdFp, `already_${req.status}`, params.now);
    }
    if (params.now > req.expiresAt) {
      this.requests.set(req.id, deepFreeze({ ...req, status: "expired" }));
      this.emit("request_expired", req.sessionId, params.now, { requestId: req.id });
      return this.reject(params.commandId, cmdFp, "request_expired", params.now);
    }
    if (req.responseCapability === "not_resumable") {
      return this.reject(params.commandId, cmdFp, "not_resumable", params.now);
    }

    const updated: QuestionInteractionRequest = deepFreeze({
      ...req,
      status: "answered",
      answerValue: params.value,
      answeredBy: params.actorId,
      answeredAt: params.now,
    });
    this.requests.set(req.id, updated);
    this.emit("request_answered", req.sessionId, params.now, {
      requestId: req.id,
      kind: "question",
      answeredBy: params.actorId,
    });
    const receipt = this.accept(params.commandId, cmdFp, params.now);
    return { receipt, request: structuredClone(updated), grant: undefined };
  }

  /**
   * Explicitly declines any pending interaction request (approval, question, secret, takeover).
   */
  decline(params: {
    readonly commandId: string;
    readonly requestId: string;
    readonly trustedActorId: string;
    readonly reason?: string;
    readonly now: number;
  }): { readonly receipt: CommandReceipt; readonly request?: InteractionRequest } {
    assertFiniteTimestamp(params.now, "now");
    const cmdFp = hashPayload({
      op: "decline",
      requestId: params.requestId,
      trustedActorId: params.trustedActorId,
      reason: params.reason ?? null,
    });
    const dup = this.checkDuplicateCommand(params.commandId, cmdFp, params.now);
    if (dup) {
      const existingReq = this.requests.get(params.requestId);
      return {
        receipt: dup,
        request: dup.accepted && existingReq ? structuredClone(existingReq) : undefined,
      };
    }

    const req = this.requests.get(params.requestId);
    if (!req) return this.reject(params.commandId, cmdFp, "request_not_found", params.now);
    if (req.status !== "pending") {
      return this.reject(params.commandId, cmdFp, `already_${req.status}`, params.now);
    }
    if (params.now > req.expiresAt) {
      this.requests.set(req.id, deepFreeze({ ...req, status: "expired" }));
      this.emit("request_expired", req.sessionId, params.now, { requestId: req.id });
      return this.reject(params.commandId, cmdFp, "request_expired", params.now);
    }
    const updated: InteractionRequest = deepFreeze({
      ...req,
      status: "declined",
      answeredBy: params.trustedActorId,
      answeredAt: params.now,
      failureReason: params.reason,
    });
    this.requests.set(req.id, updated);
    this.emit("request_declined", req.sessionId, params.now, {
      requestId: req.id,
      kind: req.kind,
      answeredBy: params.trustedActorId,
    });
    return { receipt: this.accept(params.commandId, cmdFp, params.now), request: structuredClone(updated) };
  }

  /**
   * Resolves a pending takeover request after a human completes or hands off direct control.
   */
  resolveTakeover(params: {
    readonly commandId: string;
    readonly requestId: string;
    readonly trustedActorId: string;
    readonly now: number;
  }): { readonly receipt: CommandReceipt; readonly request?: TakeoverInteractionRequest } {
    assertFiniteTimestamp(params.now, "now");
    const cmdFp = hashPayload({
      op: "resolveTakeover",
      requestId: params.requestId,
      trustedActorId: params.trustedActorId,
    });
    const dup = this.checkDuplicateCommand(params.commandId, cmdFp, params.now);
    if (dup) {
      const existingReq = this.requests.get(params.requestId);
      return {
        receipt: dup,
        request:
          dup.accepted && existingReq?.kind === "takeover" ? structuredClone(existingReq) : undefined,
      };
    }

    const req = this.requests.get(params.requestId);
    if (!req || req.kind !== "takeover") {
      return this.reject(params.commandId, cmdFp, "request_not_found", params.now);
    }
    if (req.status !== "pending") {
      return this.reject(params.commandId, cmdFp, `already_${req.status}`, params.now);
    }
    if (params.now > req.expiresAt) {
      this.requests.set(req.id, deepFreeze({ ...req, status: "expired" }));
      this.emit("request_expired", req.sessionId, params.now, { requestId: req.id });
      return this.reject(params.commandId, cmdFp, "request_expired", params.now);
    }

    const updated: TakeoverInteractionRequest = deepFreeze({
      ...req,
      status: "answered",
      answeredBy: params.trustedActorId,
      answeredAt: params.now,
    });
    this.requests.set(req.id, updated);
    this.emit("request_answered", req.sessionId, params.now, {
      requestId: req.id,
      kind: "takeover",
      resourceId: req.resourceId,
      answeredBy: params.trustedActorId,
    });
    return {
      receipt: this.accept(params.commandId, cmdFp, params.now),
      request: structuredClone(updated),
    };
  }

  /**
   * Atomically resolves an approval request and mints a bound single-use ApprovalGrant.
   * Re-verifies immutable args snapshot and constructs the grant BEFORE committing state/events.
   * Identical network retries with the same `commandId` return the active grant while preserving
   * single-winner semantics.
   */
  approve(params: {
    readonly commandId: string;
    readonly requestId: string;
    readonly scope: ApprovalScope;
    readonly expectedArgsHash: string;
    /** Server-read live business state digest (NEVER trust a client-supplied value). */
    readonly liveStateHash: string;
    readonly trustedActorId: string;
    readonly now: number;
  }): ResolveApprovalResult {
    assertFiniteTimestamp(params.now, "now");
    const cmdFp = hashPayload({
      op: "approve",
      requestId: params.requestId,
      scope: params.scope,
      expectedArgsHash: params.expectedArgsHash,
      liveStateHash: params.liveStateHash,
      trustedActorId: params.trustedActorId,
    });
    const dup = this.checkDuplicateCommand(params.commandId, cmdFp, params.now);
    if (dup) {
      const existingReq = this.requests.get(params.requestId);
      const tracked = this.trackedGrants.get(params.requestId);
      const grantStillUsable =
        dup.accepted &&
        tracked !== undefined &&
        !this.cancelledRuns.has(tracked.runId) &&
        !tracked.revoked &&
        !tracked.claimedForExecution &&
        !tracked.consumed &&
        params.now <= tracked.expiresAt &&
        !this.isCapabilityRevoked(tracked.sessionId, tracked.toolName);
      return {
        receipt: dup,
        request:
          dup.accepted && existingReq?.kind === "approval" ? structuredClone(existingReq) : undefined,
        grant: grantStillUsable ? { ...tracked.grant } : undefined,
      };
    }

    const req = this.requests.get(params.requestId);
    if (!req || req.kind !== "approval") {
      return this.reject(params.commandId, cmdFp, "request_not_found", params.now);
    }
    if (req.status !== "pending") {
      return this.reject(params.commandId, cmdFp, `already_${req.status}`, params.now);
    }
    if (params.now > req.expiresAt) {
      this.requests.set(req.id, deepFreeze({ ...req, status: "expired" }));
      this.emit("request_expired", req.sessionId, params.now, { requestId: req.id });
      return this.reject(params.commandId, cmdFp, "request_expired", params.now);
    }
    if (req.responseCapability === "not_resumable") {
      return this.reject(params.commandId, cmdFp, "not_resumable", params.now);
    }
    if (req.irreversible && params.scope === "always") {
      return this.reject(params.commandId, cmdFp, "always_scope_forbidden_for_irreversible", params.now);
    }
    const recomputedHash = fingerprintToolInvocation(req.toolName, req.arguments);
    if (recomputedHash !== req.argsHash || params.expectedArgsHash !== recomputedHash) {
      return this.reject(params.commandId, cmdFp, "args_hash_mismatch", params.now);
    }
    if (params.liveStateHash !== req.expectedStateHash) {
      this.requests.set(req.id, deepFreeze({ ...req, status: "superseded", failureReason: "state_drifted" }));
      this.emit("request_superseded", req.sessionId, params.now, {
        requestId: req.id,
        reason: "state_drifted",
      });
      return this.reject(params.commandId, cmdFp, "state_drifted", params.now);
    }
    if (this.isCapabilityRevoked(req.sessionId, req.toolName)) {
      return this.reject(params.commandId, cmdFp, "capability_revoked", params.now);
    }

    // Construct grant BEFORE mutating state so any constructor failure leaves request cleanly pending.
    const grant = createApprovalGrant({
      sessionId: req.sessionId,
      callId: req.callId,
      toolName: req.toolName,
      arguments: structuredClone(req.arguments),
      approvedBy: params.trustedActorId,
      expiresAt: req.expiresAt,
      expectedStateHash: req.expectedStateHash,
    });
    if (grant.argsHash !== req.argsHash) {
      throw new Error("Internal invariant violation: approval grant argsHash diverged from request snapshot");
    }

    const updated: ApprovalInteractionRequest = deepFreeze({
      ...req,
      status: "answered",
      grantedScope: params.scope,
      answeredBy: params.trustedActorId,
      answeredAt: params.now,
    });
    this.requests.set(req.id, updated);
    this.trackedGrants.set(req.id, {
      requestId: req.id,
      sessionId: req.sessionId,
      runId: req.runId,
      callId: req.callId,
      toolName: req.toolName,
      argsHash: req.argsHash,
      expiresAt: req.expiresAt,
      grant,
      revoked: false,
      suspendedForDelivery: false,
      claimedForExecution: false,
      consumed: false,
    });
    this.emit("request_answered", req.sessionId, params.now, {
      requestId: req.id,
      kind: "approval",
      scope: params.scope,
      answeredBy: params.trustedActorId,
    });
    return {
      receipt: this.accept(params.commandId, cmdFp, params.now),
      request: structuredClone(updated),
      grant: { ...grant },
    };
  }

  /**
   * Records provider delivery outcome independently of user answer acceptance.
   * - On delivery failure, preserves the recorded user answer, suspends approval execution
   *   (preventing un-delivered execution), and purges any unconsumed secret from the vault.
   * - Supports controlled redelivery from `delivery_failed` for non-secret requests if the
   *   request has not expired, been cancelled, or had its capability revoked.
   */
  recordDeliveryOutcome(
    requestId: string,
    delivered: boolean,
    now: number,
    failureReason?: string
  ): InteractionRequest {
    assertFiniteTimestamp(now, "now");
    const req = this.requests.get(requestId);
    if (!req || (req.status !== "answered" && req.status !== "delivery_failed")) {
      throw new Error(`Cannot record delivery outcome for request ${requestId} in state ${req?.status ?? "missing"}`);
    }
    if (req.status === "delivery_failed" && req.kind === "secret") {
      throw new Error(`Secret request ${requestId} was purged after delivery failure and cannot be redelivered`);
    }
    if (delivered) {
      if (this.cancelledRuns.has(req.runId)) {
        throw new Error(`Cannot deliver request ${requestId}: run "${req.runId}" was cancelled`);
      }
      if (now > req.expiresAt) {
        const tracked = this.trackedGrants.get(requestId);
        if (tracked) tracked.revoked = true;
        if (req.kind === "secret") this.secretVault.revokeByRequest(requestId);
        this.requests.set(req.id, deepFreeze({ ...req, status: "expired" }));
        this.emit("request_expired", req.sessionId, now, { requestId });
        throw new Error(`Cannot deliver expired request ${requestId}`);
      }
      if (req.kind === "approval") {
        const tracked = this.trackedGrants.get(requestId);
        if (!tracked || tracked.revoked || this.isCapabilityRevoked(req.sessionId, req.toolName)) {
          throw new Error(`Cannot deliver revoked approval request ${requestId}`);
        }
        tracked.suspendedForDelivery = false;
      }
    } else {
      const tracked = this.trackedGrants.get(requestId);
      if (tracked) tracked.suspendedForDelivery = true;
      if (req.kind === "secret") this.secretVault.revokeByRequest(requestId);
    }
    const next: InteractionRequest = deepFreeze(
      delivered
        ? { ...req, status: "delivered", failureReason: undefined }
        : { ...req, status: "delivery_failed", failureReason: failureReason ?? "provider_unavailable" }
    );
    this.requests.set(requestId, next);
    this.emit(delivered ? "request_delivered" : "request_delivery_failed", req.sessionId, now, {
      requestId,
      answeredBy: req.answeredBy,
      failureReason: delivered ? undefined : next.failureReason,
    });
    return structuredClone(next);
  }

  /**
   * Marks an approved, delivered, non-expired, non-revoked approval request as externally verified.
   * Non-approval requests (question / secret / takeover) cannot enter `executed`.
   */
  markExecuted(requestId: string, now: number, externalReceiptId: string): ApprovalInteractionRequest {
    assertFiniteTimestamp(now, "now");
    if (externalReceiptId.trim().length === 0) {
      throw new Error("externalReceiptId must be a non-empty string");
    }
    const req = this.requests.get(requestId);
    if (!req || req.kind !== "approval") {
      throw new Error(`Only approval requests can transition to executed (got ${req?.kind ?? "missing"})`);
    }
    const tracked = this.trackedGrants.get(requestId);
    if (!tracked || tracked.consumed) {
      throw new Error(`Approval request ${requestId} has no unconsumed grant`);
    }
    if (tracked.claimedForExecution) {
      // Execution was legitimately claimed before any post-start events; require delivered status only.
      if (req.status !== "delivered") {
        throw new Error(`Approval request ${requestId} is not executable (status=${req.status})`);
      }
    } else if (!this.canExecuteApprovedGrant(requestId, now)) {
      throw new Error(
        `Approval request ${requestId} is not executable (status=${req.status}, expired=${now > req.expiresAt}, revoked=${this.isCapabilityRevoked(req.sessionId, req.toolName)})`
      );
    }
    tracked.claimedForExecution = true;
    tracked.consumed = true;
    const next: ApprovalInteractionRequest = deepFreeze({ ...req, status: "executed" });
    this.requests.set(requestId, next);
    this.emit("request_executed", req.sessionId, now, { requestId, externalReceiptId });
    return structuredClone(next);
  }

  cancelByRun(runId: string, now: number): number {
    assertFiniteTimestamp(now, "now");
    this.cancelledRuns.add(runId);
    this.secretVault.purgeExpired(now);
    let cancelled = 0;
    for (const [id, req] of this.requests.entries()) {
      if (req.runId === runId) {
        const tracked = this.trackedGrants.get(id);
        if (tracked && !tracked.consumed) tracked.revoked = true;
        if (req.kind === "secret") this.secretVault.revokeByRequest(id);
        if (req.status === "pending") {
          this.requests.set(id, deepFreeze({ ...req, status: "cancelled" }));
          this.emit("request_cancelled", req.sessionId, now, { requestId: id, runId });
          cancelled += 1;
        }
      }
    }
    return cancelled;
  }

  /**
   * Out-of-band secret answer: enforces expiry & resumability, stores secret in vault only,
   * and records only opaque ref status in thread events.
   */
  submitSecretOutOfBand(params: {
    readonly commandId: string;
    readonly requestId: string;
    readonly secretValue: string;
    readonly trustedActorId: string;
    readonly now: number;
  }): { readonly receipt: CommandReceipt; readonly secretRef?: string } {
    assertFiniteTimestamp(params.now, "now");
    this.secretVault.purgeExpired(params.now);
    const cmdFp = hashPayload({
      op: "submitSecretOutOfBand",
      requestId: params.requestId,
      trustedActorId: params.trustedActorId,
      secretDigest: hashPayload(params.secretValue),
    });
    const dup = this.checkDuplicateCommand(params.commandId, cmdFp, params.now);
    if (dup) return { receipt: dup };

    const req = this.requests.get(params.requestId);
    if (!req || req.kind !== "secret") {
      return { receipt: this.reject(params.commandId, cmdFp, "request_not_found", params.now).receipt };
    }
    if (req.status !== "pending") {
      return { receipt: this.reject(params.commandId, cmdFp, `already_${req.status}`, params.now).receipt };
    }
    if (params.now > req.expiresAt) {
      this.requests.set(req.id, deepFreeze({ ...req, status: "expired" }));
      this.emit("request_expired", req.sessionId, params.now, { requestId: req.id });
      return { receipt: this.reject(params.commandId, cmdFp, "request_expired", params.now).receipt };
    }
    if (req.responseCapability === "not_resumable") {
      return { receipt: this.reject(params.commandId, cmdFp, "not_resumable", params.now).receipt };
    }

    const ref = this.secretVault.store(
      req.sessionId,
      req.id,
      params.secretValue,
      req.expiresAt,
      params.now
    );
    const updated: SecretInteractionRequest = deepFreeze({
      ...req,
      status: "answered",
      secretRef: ref,
      answeredBy: params.trustedActorId,
      answeredAt: params.now,
    });
    this.requests.set(req.id, updated);
    this.emit("secret_ref_issued", req.sessionId, params.now, {
      requestId: req.id,
      delivery: req.delivery,
      refIssued: true,
    });
    return { receipt: this.accept(params.commandId, cmdFp, params.now), secretRef: ref };
  }

  consumeSecretRef(
    ref: string,
    sessionId: string,
    requestId: string,
    now: number
  ): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly reason: string } {
    return this.secretVault.consumeOnce(ref, sessionId, requestId, now);
  }

  /**
   * Reduces live session state into a privacy-safe attention signal (OSC 7501 / inbox pill).
   * Filters expired requests, prioritizes blocking kinds deterministically, and strips control chars.
   */
  projectRunStatus(params: {
    readonly sessionId: string;
    readonly isRunning: boolean;
    readonly lastErrorLine?: string;
    readonly completed?: boolean;
    readonly now: number;
  }): RunStatusProjection {
    assertFiniteTimestamp(params.now, "now");
    const pending = this.listPending(params.sessionId, params.now);
    if (pending.length > 0) {
      const top = pending[0]!;
      const blockedKind: BlockedKind =
        top.kind === "approval"
          ? "permission"
          : top.kind === "question"
            ? "question"
            : top.kind === "secret"
              ? "secret"
              : "takeover";
      return {
        kind: "blocked",
        blockedKind,
        summary: sanitizeSingleLineSummary(top.title, top.kind),
        pendingRequestCount: pending.length,
        updatedAt: params.now,
      };
    }
    if (params.isRunning) {
      return { kind: "working", summary: "Working", pendingRequestCount: 0, updatedAt: params.now };
    }
    if (params.lastErrorLine) {
      return {
        kind: "error",
        summary: sanitizeSingleLineSummary(params.lastErrorLine, "Error"),
        pendingRequestCount: 0,
        updatedAt: params.now,
      };
    }
    return {
      kind: params.completed ? "done" : "idle",
      summary: params.completed ? "Completed" : "Idle",
      pendingRequestCount: 0,
      updatedAt: params.now,
    };
  }

  private accept(commandId: string, fingerprint: string, now: number): CommandReceipt {
    const receipt: CommandReceipt = {
      commandId,
      accepted: true,
      status: "applied",
      revision: this.seq,
      recordedAt: now,
    };
    this.commandReceipts.set(commandId, { receipt, fingerprint });
    return receipt;
  }

  private reject(
    commandId: string,
    fingerprint: string,
    reason: string,
    now: number
  ): { readonly receipt: CommandReceipt } {
    const receipt: CommandReceipt = {
      commandId,
      accepted: false,
      status: "rejected",
      reason,
      revision: this.seq,
      recordedAt: now,
    };
    this.commandReceipts.set(commandId, { receipt, fingerprint });
    return { receipt };
  }
}

/**
 * Bridges `InteractionRequestStore` directly into the Agent Loop's `preToolUse` execution boundary
 * (compose before `createPolicyHook` via `composeHooks`):
 * 1. Immediately denies ANY tool whose capability has been revoked for the session (even if no
 *    approval was required or a prior ApprovalGrant was already issued).
 * 2. When an approval request exists for `(sessionId, toolCall.id)`, verifies via
 *    `canExecuteApprovedGrant` AND immutable `argsHash` that the grant is delivered, unexpired,
 *    unrevoked, unconsumed, and unmodified right at tool execution time.
 */
export function createInteractionExecutionHook(
  store: InteractionRequestStore,
  options?: { readonly now?: () => number }
): HarnessHooks {
  const nowFn = options?.now ?? (() => Date.now());
  return {
    preToolUse(ctx) {
      if (store.isCapabilityRevoked(ctx.sessionId, ctx.toolCall.name)) {
        return {
          action: "deny",
          reason: `Capability "${ctx.toolCall.name}" has been revoked for session "${ctx.sessionId}"`,
        };
      }
      const approvalReq = store.findLatestApprovalByCallId(ctx.sessionId, ctx.toolCall.id);
      if (approvalReq) {
        const now = nowFn();
        const liveArgsHash = fingerprintToolInvocation(ctx.toolCall.name, ctx.toolCall.arguments);
        if (liveArgsHash !== approvalReq.argsHash) {
          return {
            action: "deny",
            reason: `Tool invocation arguments diverged from approved snapshot for "${approvalReq.id}"`,
          };
        }
        const ok =
          ctx.phase === "precheck"
            ? store.canExecuteApprovedGrant(approvalReq.id, now)
            : store.claimApprovedGrantForExecution(approvalReq.id, now);
        if (!ok) {
          return {
            action: "deny",
            reason: `Approval request "${approvalReq.id}" is not executable (status=${approvalReq.status})`,
          };
        }
      }
      return { action: "allow" };
    },
  };
}
