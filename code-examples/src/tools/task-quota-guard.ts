import { randomUUID } from "node:crypto";
import type { ToolResult } from "../core/types.js";

export interface QuotaLimits {
  /** Maximum total successful/in-flight/unknown calls across all buckets in this task. */
  readonly total: number;
  /** Per-bucket maximum calls for this task. Unknown buckets are rejected fail-closed. */
  readonly buckets: Readonly<Record<string, number>>;
}

export type QuotaExecution =
  | { readonly kind: "succeeded"; readonly result: ToolResult }
  | { readonly kind: "failed"; readonly result: ToolResult }
  | { readonly kind: "unknown"; readonly result: ToolResult };

export interface QuotaBucketSnapshot {
  readonly limit: number;
  readonly used: number;
  readonly inFlight: number;
  readonly unknownHeld: number;
  readonly remaining: number;
}

export interface QuotaSnapshot {
  readonly taskId: string;
  readonly totalLimit: number;
  readonly totalUsed: number;
  readonly totalInFlight: number;
  readonly totalUnknownHeld: number;
  readonly totalRemaining: number;
  readonly softRejectedCount: number;
  readonly buckets: Readonly<Record<string, QuotaBucketSnapshot>>;
}

interface MutableBucketState {
  readonly limit: number;
  used: number;
  inFlight: number;
  unknownHeld: number;
}

function assertNonNegativeSafeInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a finite non-negative safe integer.`);
  }
  return value;
}

function isPlainToolResult(value: unknown): value is ToolResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.output !== "string") return false;
  if (candidate.isError !== undefined && typeof candidate.isError !== "boolean") return false;
  if (
    candidate.metadata !== undefined &&
    (candidate.metadata === null ||
      typeof candidate.metadata !== "object" ||
      Array.isArray(candidate.metadata))
  ) {
    return false;
  }
  return true;
}

function hasIndeterminateMarkers(result: ToolResult): boolean {
  return (
    result.metadata?.outcome === "unknown" ||
    result.metadata?.preservePendingIntent === true
  );
}

function hasNonSuccessResultMarkers(result: ToolResult): boolean {
  const outcome = result.metadata?.outcome;
  return (
    result.isError === true ||
    result.metadata?.persistAsSucceededReceipt === false ||
    hasIndeterminateMarkers(result) ||
    outcome === "quota_blocked" ||
    outcome === "unknown_bucket" ||
    outcome === "failed"
  );
}

/**
 * Task-scoped synchronous quota guard shared across a parent agent and its subagents (Ch04/Ch07/Ch11).
 *
 * Concurrency & accounting invariants (single-process JS event loop):
 * 1. Atomic check + reserve with ZERO `await` between checking remaining quota and occupying both
 *    bucket and task-total counters, preventing parallel tool-call stampedes at `cap - 1`.
 * 2. Explicit failure (`kind: "failed"` without contradictory indeterminate markers, or a thrown
 *    error from `operation`) refunds the reservation at most once and normalizes `isError: true` +
 *    `persistAsSucceededReceipt: false`.
 * 3. Ambiguous or malformed outcomes (`kind: "unknown"`, contradictory `failed`+`unknown` markers,
 *    or invalid runtime return shapes) allocate a unique `reservationId`, retain the unit in
 *    `unknownHeld`, and emit `preservePendingIntent: true` so durable runners keep `"pending"` until
 *    reconciled once-and-only-once via `reconcileUnknown(reservationId, "succeeded" | "failed")`.
 * 4. Quota exhaustion returns an intentional soft-reject (`isError: false`,
 *    `metadata.outcome = "quota_blocked"`, `metadata.persistAsSucceededReceipt = false`) so the
 *    model switches strategy instead of entering a transient-error retry loop, while keeping
 *    telemetry observable and blocking durable `"succeeded"` receipt caching.
 * 5. Scope is single-process; multi-process deployments require atomic store / CAS counters.
 *    This guards call counts and does NOT replace exact provider billing ledgers.
 */
export class TaskQuotaGuard {
  private readonly taskId: string;
  private readonly totalLimit: number;
  private totalUsed = 0;
  private totalInFlight = 0;
  private totalUnknownHeld = 0;
  private softRejectedCount = 0;
  private readonly buckets = new Map<string, MutableBucketState>();
  /** Maps unique `reservationId -> bucket` so duplicate reconcile notifications can never release another call's slot. */
  private readonly unknownReservations = new Map<string, string>();

  constructor(taskId: string, limits: QuotaLimits) {
    if (typeof taskId !== "string" || taskId.trim().length === 0) {
      throw new Error("taskId must be a non-empty string.");
    }
    this.taskId = taskId;
    this.totalLimit = assertNonNegativeSafeInt(limits.total, "limits.total");

    if (!limits.buckets || typeof limits.buckets !== "object" || Array.isArray(limits.buckets)) {
      throw new TypeError("limits.buckets must be a plain object.");
    }
    for (const [bucket, rawLimit] of Object.entries(limits.buckets)) {
      if (bucket.trim().length === 0) {
        throw new Error("Quota bucket name must be a non-empty string.");
      }
      const limit = assertNonNegativeSafeInt(rawLimit, `limits.buckets["${bucket}"]`);
      this.buckets.set(bucket, { limit, used: 0, inFlight: 0, unknownHeld: 0 });
    }
  }

  async execute(
    bucket: string,
    operation: () => Promise<QuotaExecution>
  ): Promise<ToolResult> {
    // --- SYNCHRONOUS RESERVATION PHASE (NO `await` ALLOWED) ---
    const state = this.buckets.get(bucket);
    if (!state) {
      return {
        output: `[QUOTA_UNKNOWN_BUCKET] Quota bucket "${bucket}" is not configured for task "${this.taskId}". Execution refused fail-closed.`,
        isError: true,
        metadata: {
          outcome: "unknown_bucket",
          retryable: false,
          persistAsSucceededReceipt: false,
          taskId: this.taskId,
          bucket,
        },
      };
    }

    const bucketRemaining = state.limit - (state.used + state.inFlight + state.unknownHeld);
    const totalRemaining =
      this.totalLimit - (this.totalUsed + this.totalInFlight + this.totalUnknownHeld);

    if (bucketRemaining <= 0 || totalRemaining <= 0) {
      this.softRejectedCount += 1;
      return {
        output:
          `Quota exhausted for "${bucket}" ` +
          `(bucket remaining: ${Math.max(0, bucketRemaining)}, task total remaining: ${Math.max(0, totalRemaining)}). ` +
          `Do not retry this tool; reuse existing artifacts or switch to an alternative approach.`,
        isError: false,
        metadata: {
          outcome: "quota_blocked",
          retryable: false,
          persistAsSucceededReceipt: false,
          taskId: this.taskId,
          bucket,
          bucketRemaining: Math.max(0, bucketRemaining),
          totalRemaining: Math.max(0, totalRemaining),
        },
      };
    }

    state.inFlight += 1;
    this.totalInFlight += 1;
    // --- END SYNCHRONOUS RESERVATION PHASE ---

    let settled = false;
    const settleOnce = (kind: "succeeded" | "failed" | "unknown"): string | undefined => {
      if (settled) return undefined;
      settled = true;
      state.inFlight -= 1;
      this.totalInFlight -= 1;
      if (kind === "succeeded") {
        state.used += 1;
        this.totalUsed += 1;
        return undefined;
      }
      if (kind === "unknown") {
        state.unknownHeld += 1;
        this.totalUnknownHeld += 1;
        const reservationId = randomUUID();
        this.unknownReservations.set(reservationId, bucket);
        return reservationId;
      }
      // "failed": reservation released back to pool once.
      return undefined;
    };

    // Isolate operation throws from post-return validation so malformed return values
    // NEVER accidentally refund quota or leak `inFlight`.
    let rawOutcome: unknown;
    try {
      rawOutcome = await operation();
    } catch (err) {
      settleOnce("failed");
      throw err;
    }

    const failClosedMalformed = (detail: string): ToolResult => {
      const reservationId = settleOnce("unknown");
      return {
        output: `[QUOTA_INVALID_OUTCOME] ${detail}; quota held pending reconciliation.`,
        isError: true,
        metadata: {
          outcome: "unknown",
          reason: "invalid_execution_outcome",
          retryable: false,
          persistAsSucceededReceipt: false,
          preservePendingIntent: true,
          reservationId,
          taskId: this.taskId,
          bucket,
        },
      };
    };

    if (!rawOutcome || typeof rawOutcome !== "object" || Array.isArray(rawOutcome)) {
      return failClosedMalformed("Operation returned null or non-object outcome");
    }
    const candidate = rawOutcome as { readonly kind?: unknown; readonly result?: unknown };
    if (
      candidate.kind !== "succeeded" &&
      candidate.kind !== "failed" &&
      candidate.kind !== "unknown"
    ) {
      // Never call `String(candidate.kind)` on arbitrary objects (`{ toString: 1 }` throws!).
      const safeKindDesc =
        typeof candidate.kind === "string"
          ? JSON.stringify(candidate.kind)
          : `type ${typeof candidate.kind}`;
      return failClosedMalformed(`Operation returned unrecognized outcome kind (${safeKindDesc})`);
    }
    if (!isPlainToolResult(candidate.result)) {
      return failClosedMalformed("Operation returned malformed ToolResult (missing string output)");
    }

    const res = candidate.result;
    if (candidate.kind === "succeeded") {
      if (hasNonSuccessResultMarkers(res)) {
        return failClosedMalformed(
          "Contradictory outcome: kind='succeeded' carried error or non-persistent markers"
        );
      }
      settleOnce("succeeded");
      return res;
    }

    if (candidate.kind === "failed") {
      // Contradictory failed + indeterminate markers MUST hold reservation and preserve `"pending"`.
      if (hasIndeterminateMarkers(res)) {
        return failClosedMalformed(
          "Contradictory outcome: kind='failed' carried unknown or preservePendingIntent markers"
        );
      }
      settleOnce("failed");
      return {
        ...res,
        isError: true,
        metadata: {
          ...(res.metadata ?? {}),
          outcome: "failed",
          persistAsSucceededReceipt: false,
          taskId: this.taskId,
          bucket,
        },
      };
    }

    // `kind === "unknown"`: hold quota reservation under a unique `reservationId` AND signal
    // durable runners to preserve `"pending"`.
    const reservationId = settleOnce("unknown");
    return {
      ...res,
      isError: true,
      metadata: {
        ...(res.metadata ?? {}),
        outcome: "unknown",
        retryable: false,
        persistAsSucceededReceipt: false,
        preservePendingIntent: true,
        reservationId,
        taskId: this.taskId,
        bucket,
      },
    };
  }

  /**
   * Resolves ONE specific held `"unknown"` reservation identified by its unique `reservationId`
   * after external reconciliation confirms whether the remote provider succeeded or never executed.
   * Idempotent: duplicate notifications for the same `reservationId` return `false` and never
   * touch any other held reservation in the same bucket.
   */
  reconcileUnknown(reservationId: string, finalOutcome: "succeeded" | "failed"): boolean {
    if (typeof reservationId !== "string" || reservationId.trim().length === 0) {
      return false;
    }
    const bucket = this.unknownReservations.get(reservationId);
    if (!bucket) {
      return false;
    }
    const state = this.buckets.get(bucket);
    if (!state || state.unknownHeld <= 0 || this.totalUnknownHeld <= 0) {
      return false;
    }
    this.unknownReservations.delete(reservationId);
    state.unknownHeld -= 1;
    this.totalUnknownHeld -= 1;
    if (finalOutcome === "succeeded") {
      state.used += 1;
      this.totalUsed += 1;
    }
    return true;
  }

  snapshot(): QuotaSnapshot {
    const bucketSnap: Record<string, QuotaBucketSnapshot> = Object.create(null);
    for (const [name, s] of this.buckets.entries()) {
      const remaining = s.limit - (s.used + s.inFlight + s.unknownHeld);
      Object.defineProperty(bucketSnap, name, {
        value: Object.freeze({
          limit: s.limit,
          used: s.used,
          inFlight: s.inFlight,
          unknownHeld: s.unknownHeld,
          remaining,
        }),
        enumerable: true,
        configurable: false,
        writable: false,
      });
    }
    return Object.freeze({
      taskId: this.taskId,
      totalLimit: this.totalLimit,
      totalUsed: this.totalUsed,
      totalInFlight: this.totalInFlight,
      totalUnknownHeld: this.totalUnknownHeld,
      totalRemaining:
        this.totalLimit - (this.totalUsed + this.totalInFlight + this.totalUnknownHeld),
      softRejectedCount: this.softRejectedCount,
      buckets: Object.freeze(bucketSnap),
    });
  }
}
