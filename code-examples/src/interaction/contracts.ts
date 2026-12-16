/**
 * Chapter 14: Agent Interaction Engineering — First-Class Interaction Object Model (IOM)
 * & Four Logical Channels (Command / Fact Event / Ephemeral Display / Out-of-Band Secret).
 */

import type { ToolDefinition } from "../core/types.js";

export type PresenceLevel = "in_session" | "supervising" | "away" | "unattended";
export type ConsequenceLevel = "read_only" | "local_reversible" | "external_compensable" | "irreversible";

export type ApprovalScope = "once" | "session" | "always";
export type ResponseCapability = "live" | "message" | "not_resumable";

export type RunStatusKind = "idle" | "working" | "blocked" | "done" | "error";
export type BlockedKind = "permission" | "question" | "auth" | "secret" | "takeover";

export interface RunStatusProjection {
  readonly kind: RunStatusKind;
  readonly blockedKind?: BlockedKind;
  /** Privacy-whitelisted summary: title or error first line only — NEVER raw prompt or secret. */
  readonly summary: string;
  readonly pendingRequestCount: number;
  readonly updatedAt: number;
}

export type InteractionRequestStatus =
  | "pending"
  | "answered"
  | "delivered"
  | "delivery_failed"
  | "executed"
  | "declined"
  | "expired"
  | "cancelled"
  | "superseded";

interface BaseInteractionRequest {
  readonly id: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly title: string;
  readonly status: InteractionRequestStatus;
  readonly responseCapability: ResponseCapability;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly answeredBy?: string;
  readonly answeredAt?: number;
  readonly failureReason?: string;
}

export interface QuestionInteractionRequest extends BaseInteractionRequest {
  readonly kind: "question";
  readonly prompt: string;
  readonly options?: readonly string[];
  readonly answerValue?: string;
}

export interface ApprovalInteractionRequest extends BaseInteractionRequest {
  readonly kind: "approval";
  readonly callId: string;
  readonly toolName: string;
  readonly arguments: Record<string, unknown>;
  readonly argsHash: string;
  readonly expectedStateHash: string;
  readonly irreversible: boolean;
  /** Optional authoritative control-plane policy facts rendered verbatim on approval cards. */
  readonly targetResource?: string;
  readonly consequence?: ConsequenceLevel;
  readonly policyReason?: string;
  readonly grantedScope?: ApprovalScope;
}

export interface SecretInteractionRequest extends BaseInteractionRequest {
  readonly kind: "secret";
  readonly purpose: string;
  readonly delivery: "tool_only" | "private_temp_file";
  /** Opaque single-use reference only — raw secret NEVER enters request state or events. */
  readonly secretRef?: string;
}

export interface TakeoverInteractionRequest extends BaseInteractionRequest {
  readonly kind: "takeover";
  readonly resourceId: string;
  readonly requiredEpoch: number;
  readonly reason: string;
}

export type InteractionRequest =
  | QuestionInteractionRequest
  | ApprovalInteractionRequest
  | SecretInteractionRequest
  | TakeoverInteractionRequest;

export type InteractionCommand =
  | { readonly type: "steer"; readonly text: string }
  | { readonly type: "follow_up"; readonly text: string }
  | { readonly type: "interrupt" }
  | { readonly type: "revoke_capability"; readonly capability: string; readonly reason: string }
  | { readonly type: "answer"; readonly requestId: string; readonly value: string }
  | {
      readonly type: "approve";
      readonly requestId: string;
      readonly scope: ApprovalScope;
      readonly expectedArgsHash: string;
      /** Optional client-observed digest; the server MUST still compare against server-read `liveStateHash`. */
      readonly expectedStateHash?: string;
    }
  | { readonly type: "decline"; readonly requestId: string; readonly reason?: string }
  | { readonly type: "take_control"; readonly resourceId: string }
  | { readonly type: "release_control"; readonly resourceId: string };

export interface CommandEnvelope {
  readonly commandId: string;
  readonly sessionId: string;
  readonly runId: string;
  /** Optional optimistic-concurrency version (enforced on queued-input edits and artifact patches). */
  readonly expectedRevision?: number;
  readonly command: InteractionCommand;
}

export interface CommandReceipt {
  readonly commandId: string;
  readonly accepted: boolean;
  readonly status: "applied" | "duplicate" | "rejected";
  readonly reason?: string;
  readonly revision: number;
  readonly recordedAt: number;
}

export interface InteractionFactEvent {
  readonly seq: number;
  readonly type:
    | "command_recorded"
    | "request_created"
    | "request_answered"
    | "request_delivered"
    | "request_delivery_failed"
    | "request_executed"
    | "request_declined"
    | "request_expired"
    | "request_cancelled"
    | "request_superseded"
    | "capability_revoked"
    | "secret_ref_issued"
    | "control_owner_changed";
  readonly sessionId: string;
  readonly timestamp: number;
  readonly detail: Record<string, unknown>;
}

export type ResourceOwner = "agent" | "human" | "unclaimed";
export type ResourcePhase = "active" | "draining";

export interface ResourceControlState {
  readonly resourceId: string;
  readonly owner: ResourceOwner;
  readonly epoch: number;
  readonly phase: ResourcePhase;
  readonly inFlightCount: number;
  readonly domRefVersion: number;
}

export type DisclosureLevel = "show_all" | "hide_successful" | "hide_all" | "zen";

export interface TimelineEntry {
  readonly id: string;
  readonly turnId?: string;
  readonly kind:
    | "tool_ok"
    | "tool_error"
    | "tool_running"
    | "request"
    | "message"
    | "status"
    | "thinking";
  readonly title: string;
  readonly toolName?: string;
  readonly sideEffect?: ToolDefinition["sideEffect"];
  readonly status?: "running" | "ok" | "error";
  /** Monotonic sequence for live streaming updates (prevents stale frames reviving completed calls). */
  readonly updateSeq?: number;
  /** Distinguishes terminal/runtime errors (L0, never hidden) from mid-turn self-healed tool errors. */
  readonly errorScope?: "runtime" | "tool_recovered";
  readonly pending?: boolean;
  readonly truncated?: boolean;
  readonly rawBytes?: number;
  readonly shownBytes?: number;
  readonly summaryText?: string;
}

export type InboxBucket = "pinned" | "active" | "working" | "snoozed" | "settled";
export type AttentionDecision = "silent" | "timeline" | "inbox" | "notify" | "escalate";

export interface ArtifactNode {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly text: string;
}

export interface ArtifactDocument {
  readonly id: string;
  readonly revision: number;
  readonly nodes: Record<string, ArtifactNode>;
}

export type ArtifactEditOp =
  | { readonly op: "move"; readonly nodeId: string; readonly dx: number; readonly dy: number }
  | { readonly op: "set_text"; readonly nodeId: string; readonly text: string };

export interface ArtifactEditProposal {
  readonly artifactId: string;
  readonly baseRevision: number;
  readonly operations: readonly ArtifactEditOp[];
}
