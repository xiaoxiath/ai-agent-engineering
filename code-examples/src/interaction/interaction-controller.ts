import { randomUUID } from "node:crypto";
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
  InteractionFactEvent,
  InteractionRequest,
  QuestionInteractionRequest,
  ResponseCapability,
  RunStatusProjection,
  SecretInteractionRequest,
} from "./contracts.js";

export interface QueuedUserInput {
  readonly commandId: string;
  readonly channel: "steer" | "follow_up";
  readonly text: string;
  readonly revision: number;
  readonly status: "queued" | "consumed" | "cancelled";
}

/**
 * Command-identified steering & follow-up queue with revision-safe editing.
 * Distinguishes network retries (same commandId) from intentional duplicates (new commandId),
 * and prevents silent clobbering when another device consumes a queued item mid-edit.
 */
export class InteractionCommandQueue {
  private readonly items: QueuedUserInput[] = [];
  private readonly seenCommandIds = new Map<string, CommandReceipt>();
  private revision = 0;

  enqueue(
    commandId: string,
    channel: "steer" | "follow_up",
    text: string,
    now: number
  ): { readonly receipt: CommandReceipt; readonly item: QueuedUserInput } {
    const existing = this.seenCommandIds.get(commandId);
    if (existing) {
      const found = this.items.find((i) => i.commandId === commandId)!;
      return {
        receipt: { ...existing, status: "duplicate" },
        item: found,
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
    this.seenCommandIds.set(commandId, receipt);
    return { receipt, item };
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
    return { ok: true, item: updated };
  }

  consumeNext(channel: "steer" | "follow_up"): QueuedUserInput | null {
    const idx = this.items.findIndex((i) => i.channel === channel && i.status === "queued");
    if (idx < 0) return null;
    const item = this.items[idx]!;
    const consumed: QueuedUserInput = { ...item, status: "consumed" };
    this.items[idx] = consumed;
    return consumed;
  }

  listQueued(channel?: "steer" | "follow_up"): readonly QueuedUserInput[] {
    return this.items.filter(
      (i) => i.status === "queued" && (channel === undefined || i.channel === channel)
    );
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
 * so passwords, tokens, and sudo credentials NEVER enter prompts, events, or UI projections.
 */
export class OutOfBandSecretVault {
  private readonly entries = new Map<string, SecretVaultEntry>();

  store(sessionId: string, requestId: string, secretValue: string, expiresAt: number): string {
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

  consumeOnce(
    ref: string,
    sessionId: string,
    now: number
  ): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly reason: string } {
    const entry = this.entries.get(ref);
    if (!entry || entry.sessionId !== sessionId) {
      return { ok: false, reason: "invalid_ref" };
    }
    if (entry.consumed) {
      return { ok: false, reason: "ref_unavailable" };
    }
    if (now > entry.expiresAt) {
      this.entries.delete(ref);
      return { ok: false, reason: "ref_expired" };
    }
    entry.consumed = true;
    const value = entry.value;
    entry.value = "";
    this.entries.delete(ref);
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

/**
 * Control-plane store for first-class blocking InteractionRequests.
 * Separates user answer recording, provider delivery confirmation, and execution receipt,
 * and enforces atomic single-winner resolution across concurrent devices.
 */
export class InteractionRequestStore {
  private readonly requests = new Map<string, InteractionRequest>();
  private readonly commandReceipts = new Map<string, CommandReceipt>();
  private readonly events: InteractionFactEvent[] = [];
  private readonly revokedCapabilities = new Set<string>();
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
    return this.events;
  }

  getRequest(requestId: string): InteractionRequest | undefined {
    return this.requests.get(requestId);
  }

  listPending(sessionId?: string): readonly InteractionRequest[] {
    return [...this.requests.values()].filter(
      (r) => r.status === "pending" && (sessionId === undefined || r.sessionId === sessionId)
    );
  }

  revokeCapability(sessionId: string, capability: string, reason: string, now: number): void {
    this.revokedCapabilities.add(`${sessionId}:${capability}`);
    this.emit("capability_revoked", sessionId, now, { capability, reason });
  }

  isCapabilityRevoked(sessionId: string, capability: string): boolean {
    return this.revokedCapabilities.has(`${sessionId}:${capability}`);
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
    const req: QuestionInteractionRequest = {
      kind: "question",
      id: params.id,
      sessionId: params.sessionId,
      runId: params.runId,
      title: params.title,
      prompt: params.prompt,
      options: params.options,
      status: "pending",
      responseCapability: params.responseCapability,
      createdAt: params.now,
      expiresAt: params.now + params.ttlMs,
    };
    this.requests.set(req.id, req);
    this.emit("request_created", req.sessionId, params.now, {
      requestId: req.id,
      kind: req.kind,
      title: req.title,
      responseCapability: req.responseCapability,
    });
    return req;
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
    readonly responseCapability: ResponseCapability;
    readonly now: number;
    readonly ttlMs: number;
  }): ApprovalInteractionRequest {
    const argsHash = fingerprintToolInvocation(params.toolName, params.arguments);
    const req: ApprovalInteractionRequest = {
      kind: "approval",
      id: params.id,
      sessionId: params.sessionId,
      runId: params.runId,
      title: params.title,
      callId: params.callId,
      toolName: params.toolName,
      arguments: { ...params.arguments },
      argsHash,
      expectedStateHash: params.expectedStateHash,
      irreversible: params.irreversible,
      status: "pending",
      responseCapability: params.responseCapability,
      createdAt: params.now,
      expiresAt: params.now + params.ttlMs,
    };
    this.requests.set(req.id, req);
    this.emit("request_created", req.sessionId, params.now, {
      requestId: req.id,
      kind: req.kind,
      title: req.title,
      toolName: req.toolName,
      argsHash,
      irreversible: req.irreversible,
    });
    return req;
  }

  createSecretRequest(params: {
    readonly id: string;
    readonly sessionId: string;
    readonly runId: string;
    readonly title: string;
    readonly purpose: string;
    readonly delivery: "tool_only" | "private_temp_file";
    readonly now: number;
    readonly ttlMs: number;
  }): SecretInteractionRequest {
    const req: SecretInteractionRequest = {
      kind: "secret",
      id: params.id,
      sessionId: params.sessionId,
      runId: params.runId,
      title: params.title,
      purpose: params.purpose,
      delivery: params.delivery,
      status: "pending",
      responseCapability: "live",
      createdAt: params.now,
      expiresAt: params.now + params.ttlMs,
    };
    this.requests.set(req.id, req);
    this.emit("request_created", req.sessionId, params.now, {
      requestId: req.id,
      kind: req.kind,
      title: req.title,
      delivery: req.delivery,
    });
    return req;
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
    const dup = this.commandReceipts.get(params.commandId);
    if (dup) return { receipt: { ...dup, status: "duplicate" } };

    const req = this.requests.get(params.requestId);
    if (!req || req.kind !== "question") {
      return this.reject(params.commandId, "request_not_found", params.now);
    }
    if (req.status !== "pending") {
      return this.reject(params.commandId, `already_${req.status}`, params.now);
    }
    if (params.now > req.expiresAt) {
      this.requests.set(req.id, { ...req, status: "expired" });
      this.emit("request_expired", req.sessionId, params.now, { requestId: req.id });
      return this.reject(params.commandId, "request_expired", params.now);
    }
    if (req.responseCapability === "not_resumable") {
      return this.reject(params.commandId, "not_resumable", params.now);
    }

    const updated: QuestionInteractionRequest = {
      ...req,
      status: "answered",
      answerValue: params.value,
      answeredBy: params.actorId,
      answeredAt: params.now,
    };
    this.requests.set(req.id, updated);
    this.emit("request_answered", req.sessionId, params.now, {
      requestId: req.id,
      kind: "question",
      answeredBy: params.actorId,
    });
    const receipt = this.accept(params.commandId, params.now);
    return { receipt, request: updated, grant: undefined };
  }

  /**
   * Atomically resolves an approval request and mints a bound single-use ApprovalGrant.
   * Principal identity MUST be injected by trusted auth middleware, never trusted from client payload.
   */
  approve(params: {
    readonly commandId: string;
    readonly requestId: string;
    readonly scope: ApprovalScope;
    readonly expectedArgsHash: string;
    readonly liveStateHash: string;
    readonly trustedActorId: string;
    readonly now: number;
  }): ResolveApprovalResult {
    const dup = this.commandReceipts.get(params.commandId);
    if (dup) return { receipt: { ...dup, status: "duplicate" } };

    const req = this.requests.get(params.requestId);
    if (!req || req.kind !== "approval") {
      return this.reject(params.commandId, "request_not_found", params.now);
    }
    if (req.status !== "pending") {
      return this.reject(params.commandId, `already_${req.status}`, params.now);
    }
    if (params.now > req.expiresAt) {
      this.requests.set(req.id, { ...req, status: "expired" });
      this.emit("request_expired", req.sessionId, params.now, { requestId: req.id });
      return this.reject(params.commandId, "request_expired", params.now);
    }
    if (req.responseCapability === "not_resumable") {
      return this.reject(params.commandId, "not_resumable", params.now);
    }
    if (req.irreversible && params.scope === "always") {
      return this.reject(params.commandId, "always_scope_forbidden_for_irreversible", params.now);
    }
    if (params.expectedArgsHash !== req.argsHash) {
      return this.reject(params.commandId, "args_hash_mismatch", params.now);
    }
    if (params.liveStateHash !== req.expectedStateHash) {
      this.requests.set(req.id, { ...req, status: "superseded", failureReason: "state_drifted" });
      this.emit("request_superseded", req.sessionId, params.now, {
        requestId: req.id,
        reason: "state_drifted",
      });
      return this.reject(params.commandId, "state_drifted", params.now);
    }
    if (this.isCapabilityRevoked(req.sessionId, req.toolName)) {
      return this.reject(params.commandId, "capability_revoked", params.now);
    }

    const updated: ApprovalInteractionRequest = {
      ...req,
      status: "answered",
      grantedScope: params.scope,
      answeredBy: params.trustedActorId,
      answeredAt: params.now,
    };
    this.requests.set(req.id, updated);
    this.emit("request_answered", req.sessionId, params.now, {
      requestId: req.id,
      kind: "approval",
      scope: params.scope,
      answeredBy: params.trustedActorId,
    });

    const grant = createApprovalGrant({
      sessionId: req.sessionId,
      callId: req.callId,
      toolName: req.toolName,
      arguments: req.arguments,
      approvedBy: params.trustedActorId,
      expiresAt: req.expiresAt,
      expectedStateHash: req.expectedStateHash,
    });
    return { receipt: this.accept(params.commandId, params.now), request: updated, grant };
  }

  /**
   * Records provider delivery outcome independently of user answer acceptance.
   * If provider disappeared, the recorded user answer is preserved while status becomes delivery_failed.
   */
  recordDeliveryOutcome(
    requestId: string,
    delivered: boolean,
    now: number,
    failureReason?: string
  ): InteractionRequest {
    const req = this.requests.get(requestId);
    if (!req || req.status !== "answered") {
      throw new Error(`Cannot record delivery outcome for request ${requestId} in state ${req?.status ?? "missing"}`);
    }
    const next: InteractionRequest = delivered
      ? { ...req, status: "delivered" }
      : { ...req, status: "delivery_failed", failureReason: failureReason ?? "provider_unavailable" };
    this.requests.set(requestId, next);
    this.emit(delivered ? "request_delivered" : "request_delivery_failed", req.sessionId, now, {
      requestId,
      answeredBy: req.answeredBy,
      failureReason: delivered ? undefined : next.failureReason,
    });
    return next;
  }

  markExecuted(requestId: string, now: number, externalReceiptId: string): InteractionRequest {
    const req = this.requests.get(requestId);
    if (!req || req.status !== "delivered") {
      throw new Error(`Cannot mark request ${requestId} executed before delivery confirmation`);
    }
    const next: InteractionRequest = { ...req, status: "executed" };
    this.requests.set(requestId, next);
    this.emit("request_executed", req.sessionId, now, { requestId, externalReceiptId });
    return next;
  }

  cancelByRun(runId: string, now: number): number {
    let cancelled = 0;
    for (const [id, req] of this.requests.entries()) {
      if (req.runId === runId && req.status === "pending") {
        this.requests.set(id, { ...req, status: "cancelled" });
        this.emit("request_cancelled", req.sessionId, now, { requestId: id, runId });
        cancelled += 1;
      }
    }
    return cancelled;
  }

  /**
   * Out-of-band secret answer: secret value enters vault only; thread events receive opaque ref status only.
   */
  submitSecretOutOfBand(params: {
    readonly commandId: string;
    readonly requestId: string;
    readonly secretValue: string;
    readonly trustedActorId: string;
    readonly now: number;
  }): { readonly receipt: CommandReceipt; readonly secretRef?: string } {
    const dup = this.commandReceipts.get(params.commandId);
    if (dup) return { receipt: { ...dup, status: "duplicate" } };

    const req = this.requests.get(params.requestId);
    if (!req || req.kind !== "secret" || req.status !== "pending") {
      return { receipt: this.reject(params.commandId, "secret_request_not_pending", params.now).receipt };
    }
    const ref = this.secretVault.store(req.sessionId, req.id, params.secretValue, req.expiresAt);
    const updated: SecretInteractionRequest = {
      ...req,
      status: "answered",
      secretRef: ref,
      answeredBy: params.trustedActorId,
      answeredAt: params.now,
    };
    this.requests.set(req.id, updated);
    this.emit("secret_ref_issued", req.sessionId, params.now, {
      requestId: req.id,
      delivery: req.delivery,
      refIssued: true,
    });
    return { receipt: this.accept(params.commandId, params.now), secretRef: ref };
  }

  consumeSecretRef(
    ref: string,
    sessionId: string,
    now: number
  ): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly reason: string } {
    return this.secretVault.consumeOnce(ref, sessionId, now);
  }

  /**
   * Reduces live session state into a privacy-safe attention signal (OSC 7501 / inbox pill).
   * Only emits whitelisted request titles or first error line — NEVER raw user prompt or secret.
   */
  projectRunStatus(params: {
    readonly sessionId: string;
    readonly isRunning: boolean;
    readonly lastErrorLine?: string;
    readonly completed?: boolean;
    readonly now: number;
  }): RunStatusProjection {
    const pending = this.listPending(params.sessionId);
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
        summary: top.title.split(/\r?\n/, 1)[0] ?? top.kind,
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
        summary: params.lastErrorLine.split(/\r?\n/, 1)[0] ?? "Error",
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

  private accept(commandId: string, now: number): CommandReceipt {
    const receipt: CommandReceipt = {
      commandId,
      accepted: true,
      status: "applied",
      revision: this.seq,
      recordedAt: now,
    };
    this.commandReceipts.set(commandId, receipt);
    return receipt;
  }

  private reject(commandId: string, reason: string, now: number): { readonly receipt: CommandReceipt } {
    const receipt: CommandReceipt = {
      commandId,
      accepted: false,
      status: "rejected",
      reason,
      revision: this.seq,
      recordedAt: now,
    };
    this.commandReceipts.set(commandId, receipt);
    return { receipt };
  }
}
