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

/**
 * Task-scoped synchronous quota guard shared across a parent agent and its subagents (Ch04/Ch07/Ch11).
 *
 * Concurrency & accounting invariants (single-process JS event loop):
 * 1. Atomic check + reserve with ZERO `await` between checking remaining quota and occupying both
 *    bucket and task-total counters, preventing parallel tool-call stampedes at `cap - 1`.
 * 2. Explicit failure (`kind: "failed"` or thrown error) refunds the reservation at most once.
 *    Ambiguous outcomes (`kind: "unknown"`) retain the reservation pending external reconciliation.
 * 3. Quota exhaustion returns an intentional soft-reject (`isError: false`,
 *    `metadata.outcome = "quota_blocked"`, `metadata.persistAsSucceededReceipt = false`) so the
 *    model switches strategy instead of entering a transient-error retry loop, while keeping
 *    telemetry observable and blocking durable receipt caching.
 * 4. Scope is single-process; multi-process deployments require atomic store / CAS counters.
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
    const settleOnce = (kind: "succeeded" | "failed" | "unknown") => {
      if (settled) return;
      settled = true;
      state.inFlight -= 1;
      this.totalInFlight -= 1;
      if (kind === "succeeded") {
        state.used += 1;
        this.totalUsed += 1;
      } else if (kind === "unknown") {
        state.unknownHeld += 1;
        this.totalUnknownHeld += 1;
      }
      // "failed": reservation released back to pool once.
    };

    try {
      const outcome = await operation();
      if (outcome.kind === "succeeded") {
        settleOnce("succeeded");
        return outcome.result;
      }
      if (outcome.kind === "failed") {
        settleOnce("failed");
        return outcome.result;
      }
      // "unknown" (or unrecognized): retain reservation until reconciled.
      settleOnce("unknown");
      return outcome.result;
    } catch (err) {
      settleOnce("failed");
      throw err;
    }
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
