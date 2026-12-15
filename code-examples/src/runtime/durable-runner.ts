/**
 * Durable Execution Primitives: Atomic Checkpoint Store & Cross-Session Idempotency Ledger (Ch08 & Ch15).
 *
 * Delivery semantics (precise distributed-systems contract):
 * - Deduplicates across sessions and concurrent instances within an injective `(tenantId, idempotencyKey)`
 *   scope using a race-free POSIX Lamport Bakery cross-process lock (`file-lock.ts`) and atomic
 *   temp-file + fsync + rename writes.
 * - Canonical `v3.effect.<sha256(JSON.stringify([tenantId, key]))>.json` records stay mathematically
 *   disjoint across tenants while transparently migrating/reconciling legacy `v2.effect` records
 *   (strictly verifying `tenantId` and `idempotencyKey` equality before adopting).
 * - Distinguishes `"pending"` (intent written before external call), `"succeeded"` (replayable),
 *   and transient failed attempts (`isError: true` is NOT permanently cached so retries can succeed).
 * - Becomes **effectively-once end-to-end** ONLY when the downstream payment/API service also
 *   honors the same business `idempotencyKey` AND recovery runs `reconcile()` when a crash leaves
 *   a `"pending"` intent whose remote outcome is unknown (if `reconcile()` fails or returns
 *   `isError: true`, recovery fails closed without re-executing `effectFn()`).
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type { Message, ToolCall, ToolResult } from "../core/types.js";
import { withCrossProcessFileLock, type FileLockOptions } from "./file-lock.js";

export interface IdempotentEffectRecord {
  readonly tenantId: string;
  readonly idempotencyKey: string;
  readonly sessionId: string;
  readonly status: "pending" | "succeeded";
  readonly result?: ToolResult;
  readonly updatedAt: string;
}

export interface SessionCheckpoint {
  readonly sessionId: string;
  /** Optional tenant namespace owning legacy session-local `completedEffects` (defaults to `"default"`). */
  readonly tenantId?: string;
  readonly status: "running" | "waiting_human_approval" | "completed" | "rejected";
  readonly messages: readonly Message[];
  readonly pendingToolCall?: ToolCall;
  readonly pendingReason?: string;
  readonly completedEffects: Record<string, ToolResult>;
  /** Tracks which tenant owns each mirrored `completedEffects` key to prevent cross-tenant replay. */
  readonly effectTenants?: Record<string, string>;
  readonly updatedAt: string;
}

/**
 * Injective composite key encoding: `JSON.stringify([tenantId, idempotencyKey])` guarantees
 * `("foo", "bar::k")` and `("foo::bar", "k")` NEVER collide regardless of delimiter characters.
 */
function encodeEffectScopeKey(tenantId: string, idempotencyKey: string): string {
  return JSON.stringify([tenantId, idempotencyKey]);
}

function encodeLegacyV2ScopeKey(tenantId: string, idempotencyKey: string): string {
  return `${tenantId}::${idempotencyKey}`;
}

export class FileCheckpointStore {
  private readonly dir: string;
  private readonly lockOptions: FileLockOptions;

  constructor(dir: string, lockOptions: FileLockOptions = {}) {
    this.dir = path.resolve(dir);
    this.lockOptions = lockOptions;
  }

  get baseDir(): string {
    return this.dir;
  }

  private pathFor(sessionId: string): string {
    const encoded = Buffer.from(sessionId, "utf8").toString("hex");
    // `v2.` prefix contains `.` (outside base64url), guaranteeing disjointness from legacy files.
    return path.join(this.dir, `v2.${encoded}.checkpoint.json`);
  }

  private legacyPathFor(sessionId: string): string {
    const encoded = Buffer.from(sessionId, "utf8").toString("base64url");
    return path.join(this.dir, `${encoded}.checkpoint.json`);
  }

  private hashKey(raw: string): string {
    return createHash("sha256").update(raw).digest("hex");
  }

  private effectRecordPath(tenantId: string, idempotencyKey: string): string {
    return path.join(this.dir, `v3.effect.${this.hashKey(encodeEffectScopeKey(tenantId, idempotencyKey))}.json`);
  }

  private legacyV2EffectRecordPath(tenantId: string, idempotencyKey: string): string {
    return path.join(
      this.dir,
      `v2.effect.${this.hashKey(encodeLegacyV2ScopeKey(tenantId, idempotencyKey))}.json`
    );
  }

  private async atomicWriteJson(target: string, payload: unknown): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const tmp = `${target}.${randomUUID()}.tmp`;
    const handle = await open(tmp, "w");
    try {
      await handle.writeFile(JSON.stringify(payload, null, 2), "utf8");
      await handle.sync();
    } catch (err) {
      await handle.close();
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
    await handle.close();
    await rename(tmp, target);
  }

  /** Atomic write: write to temp file, flush to disk (`sync`), then atomically rename. */
  async save(cp: SessionCheckpoint): Promise<void> {
    await this.atomicWriteJson(this.pathFor(cp.sessionId), cp);
  }

  /** Fail-closed load: returns null ONLY on ENOENT; throws on corrupt/unreadable files. */
  async load(sessionId: string): Promise<SessionCheckpoint | null> {
    try {
      const raw = await readFile(this.pathFor(sessionId), "utf8");
      return JSON.parse(raw) as SessionCheckpoint;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }

    // Verified backward-compatible fallback for legacy `base64url` checkpoints:
    // accept ONLY if `parsed.sessionId === sessionId` (prevents case-insensitive collisions).
    try {
      const legacyRaw = await readFile(this.legacyPathFor(sessionId), "utf8");
      const parsed = JSON.parse(legacyRaw) as SessionCheckpoint;
      return parsed.sessionId === sessionId ? parsed : null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  async loadEffectRecord(tenantId: string, idempotencyKey: string): Promise<IdempotentEffectRecord | null> {
    try {
      const raw = await readFile(this.effectRecordPath(tenantId, idempotencyKey), "utf8");
      const parsed = JSON.parse(raw) as IdempotentEffectRecord;
      if (parsed.tenantId !== tenantId || parsed.idempotencyKey !== idempotencyKey) {
        throw new Error(
          `Idempotent effect ledger hash collision detected for tenant="${tenantId}", key="${idempotencyKey}"`
        );
      }
      return parsed;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }

    // Verified backward-compatible fallback for legacy `v2.effect.<sha256(tenantId::key)>.json` files:
    // ONLY adopt if `tenantId` AND `idempotencyKey` match verbatim (prevents delimiter collisions!).
    try {
      const legacyRaw = await readFile(this.legacyV2EffectRecordPath(tenantId, idempotencyKey), "utf8");
      const parsed = JSON.parse(legacyRaw) as IdempotentEffectRecord;
      return parsed.tenantId === tenantId && parsed.idempotencyKey === idempotencyKey ? parsed : null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  private async removeVerifiedLegacyV2Effect(tenantId: string, idempotencyKey: string): Promise<void> {
    const legacyPath = this.legacyV2EffectRecordPath(tenantId, idempotencyKey);
    try {
      const raw = await readFile(legacyPath, "utf8");
      const parsed = JSON.parse(raw) as IdempotentEffectRecord;
      if (parsed.tenantId === tenantId && parsed.idempotencyKey === idempotencyKey) {
        await unlink(legacyPath).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== "ENOENT") throw err;
        });
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  async saveEffectRecord(
    tenantId: string,
    idempotencyKey: string,
    record: IdempotentEffectRecord
  ): Promise<void> {
    await this.atomicWriteJson(this.effectRecordPath(tenantId, idempotencyKey), record);
    await this.removeVerifiedLegacyV2Effect(tenantId, idempotencyKey);
  }

  async deleteEffectRecord(tenantId: string, idempotencyKey: string): Promise<void> {
    await unlink(this.effectRecordPath(tenantId, idempotencyKey)).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
    });
    await this.removeVerifiedLegacyV2Effect(tenantId, idempotencyKey);
  }

  async withEffectLock<T>(tenantId: string, idempotencyKey: string, fn: () => Promise<T>): Promise<T> {
    const scopeKey = encodeEffectScopeKey(tenantId, idempotencyKey);
    const lockPath = path.join(this.dir, `v3.effect.${this.hashKey(scopeKey)}.lock`);
    return withCrossProcessFileLock(lockPath, scopeKey, fn, this.lockOptions);
  }

  /** Serializes read-modify-write updates to a single session checkpoint file across processes. */
  async recordCompletedEffectOnSession(
    fallbackCheckpoint: SessionCheckpoint,
    tenantId: string,
    idempotencyKey: string,
    result: ToolResult
  ): Promise<SessionCheckpoint> {
    const encoded = Buffer.from(fallbackCheckpoint.sessionId, "utf8").toString("hex");
    const lockPath = path.join(this.dir, `v2.session.${encoded}.lock`);
    return withCrossProcessFileLock(
      lockPath,
      `session:${fallbackCheckpoint.sessionId}`,
      async () => {
        const latest = (await this.load(fallbackCheckpoint.sessionId)) ?? fallbackCheckpoint;
        const checkpointTenant = latest.tenantId ?? "default";
        if (checkpointTenant !== tenantId) {
          // Never write into or leak another tenant's session-local `completedEffects` map;
          // return a tenant-scoped view backed by this tenant's `v3.effect.<hash>.json` record.
          return {
            ...latest,
            tenantId,
            completedEffects: { [idempotencyKey]: result },
            effectTenants: { [idempotencyKey]: tenantId },
          };
        }
        const updated: SessionCheckpoint = {
          ...latest,
          completedEffects: {
            ...latest.completedEffects,
            [idempotencyKey]: result,
          },
          effectTenants: {
            ...(latest.effectTenants ?? {}),
            [idempotencyKey]: tenantId,
          },
          updatedAt: new Date().toISOString(),
        };
        await this.save(updated);
        return updated;
      },
      this.lockOptions
    );
  }
}

export interface ExecuteIdempotentEffectOptions {
  /** Tenant namespace for cross-session uniqueness (default: `"default"`). */
  readonly tenantId?: string;
  /**
   * Downstream reconciliation probe invoked when a prior attempt crashed after writing
   * a `"pending"` intent (outcome unknown).
   * - Return a non-error `ToolResult` if downstream confirms the side effect already succeeded.
   * - Return `null` ONLY if downstream authoritatively confirms the side effect NEVER executed.
   * - Returning `{ isError: true, ... }` or throwing keeps `"pending"` intact and fails closed
   *   without re-executing `effectFn()`.
   */
  readonly reconcile?: () => Promise<ToolResult | null>;
}

/**
 * Executes a side-effecting tool with cross-session `(tenantId, idempotencyKey)` locking,
 * write-ahead `"pending"` intent logging, fail-closed downstream reconciliation on crash recovery,
 * and strict separation between succeeded receipts and retryable errors (`isError: true` is
 * NOT permanently cached as completed).
 */
export async function executeIdempotentEffect(
  store: FileCheckpointStore,
  fallbackCheckpoint: SessionCheckpoint,
  idempotencyKey: string,
  effectFn: () => Promise<ToolResult>,
  options: ExecuteIdempotentEffectOptions = {}
): Promise<{
  readonly result: ToolResult;
  readonly replayed: boolean;
  readonly reconciled?: boolean;
  readonly checkpoint: SessionCheckpoint;
}> {
  const tenantId = options.tenantId ?? "default";

  return store.withEffectLock(tenantId, idempotencyKey, async () => {
    const existingRecord = await store.loadEffectRecord(tenantId, idempotencyKey);

    // 1. Check cross-session effect ledger first, then tenant-verified legacy checkpoint fallback.
    if (existingRecord?.status === "succeeded" && existingRecord.result) {
      const latest = (await store.load(fallbackCheckpoint.sessionId)) ?? fallbackCheckpoint;
      const checkpointTenant = latest.tenantId ?? "default";
      const synced =
        checkpointTenant === tenantId && latest.completedEffects[idempotencyKey] !== undefined
          ? latest
          : await store.recordCompletedEffectOnSession(
              fallbackCheckpoint,
              tenantId,
              idempotencyKey,
              existingRecord.result
            );
      return { result: existingRecord.result, replayed: true, checkpoint: synced };
    }

    const initialCp = (await store.load(fallbackCheckpoint.sessionId)) ?? fallbackCheckpoint;
    const legacyOwner = initialCp.effectTenants?.[idempotencyKey] ?? initialCp.tenantId ?? "default";
    const legacyCached =
      legacyOwner === tenantId ? initialCp.completedEffects[idempotencyKey] : undefined;
    if (legacyCached && !legacyCached.isError) {
      return { result: legacyCached, replayed: true, checkpoint: initialCp };
    }

    // 2. If a prior attempt crashed in the dual-write window (`status === "pending"`),
    //    query downstream via `reconcile()` BEFORE risking a duplicate remote call!
    if (existingRecord?.status === "pending") {
      if (!options.reconcile) {
        throw new Error(
          `Idempotent effect "${idempotencyKey}" has an unresolved "pending" intent from a prior crash; supply reconcile() to verify downstream outcome before retrying.`
        );
      }
      const remoteReceipt = await options.reconcile();
      if (remoteReceipt !== null) {
        if (remoteReceipt.isError) {
          // Reconciliation failed / indeterminate -> keep `"pending"` intact and NEVER re-execute!
          throw new Error(
            `Reconciliation failed for pending idempotent effect "${idempotencyKey}": ${remoteReceipt.output}; keeping "pending" and refusing to re-execute.`
          );
        }
        await store.saveEffectRecord(tenantId, idempotencyKey, {
          tenantId,
          idempotencyKey,
          sessionId: initialCp.sessionId,
          status: "succeeded",
          result: remoteReceipt,
          updatedAt: new Date().toISOString(),
        });
        const updated = await store.recordCompletedEffectOnSession(
          fallbackCheckpoint,
          tenantId,
          idempotencyKey,
          remoteReceipt
        );
        return { result: remoteReceipt, replayed: true, reconciled: true, checkpoint: updated };
      }
      // `remoteReceipt === null` means downstream authoritatively confirmed it NEVER ran -> safe to proceed.
    }

    // 3. Persist write-ahead `"pending"` intent BEFORE invoking the external effect.
    //    If `effectFn()` throws (e.g., crash or unknown network outcome), `"pending"` stays
    //    on disk so recovery must reconcile before retrying.
    await store.saveEffectRecord(tenantId, idempotencyKey, {
      tenantId,
      idempotencyKey,
      sessionId: initialCp.sessionId,
      status: "pending",
      updatedAt: new Date().toISOString(),
    });

    const freshResult = await effectFn();

    // 4. Structured tool-reported failure (`isError: true`): clear `"pending"` intent and
    //    do NOT poison `completedEffects` so callers can safely retry!
    if (freshResult.isError) {
      await store.deleteEffectRecord(tenantId, idempotencyKey);
      const latest = (await store.load(fallbackCheckpoint.sessionId)) ?? fallbackCheckpoint;
      return { result: freshResult, replayed: false, checkpoint: latest };
    }

    // 5. Commit `"succeeded"` receipt to cross-session effect store AND session checkpoint
    //    under a short per-session lock so concurrent keys never clobber each other!
    await store.saveEffectRecord(tenantId, idempotencyKey, {
      tenantId,
      idempotencyKey,
      sessionId: initialCp.sessionId,
      status: "succeeded",
      result: freshResult,
      updatedAt: new Date().toISOString(),
    });

    const updated = await store.recordCompletedEffectOnSession(
      fallbackCheckpoint,
      tenantId,
      idempotencyKey,
      freshResult
    );
    return { result: freshResult, replayed: false, checkpoint: updated };
  });
}
