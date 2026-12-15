/**
 * Durable Execution Primitives: Atomic Checkpoint Store & Cross-Session Idempotency Ledger (Ch08 & Ch15).
 *
 * Delivery semantics (precise distributed-systems contract):
 * - Deduplicates across sessions and concurrent instances within a `(tenantId, idempotencyKey)`
 *   scope using a cross-process locked directory ledger + atomic temp-file + fsync + rename writes.
 * - Distinguishes `"pending"` (intent written before external call), `"succeeded"` (replayable),
 *   and transient failed attempts (`isError: true` is NOT permanently cached so retries can succeed).
 * - Becomes **effectively-once end-to-end** ONLY when the downstream payment/API service also
 *   honors the same business `idempotencyKey` AND recovery runs `reconcile()` when a crash leaves
 *   a `"pending"` intent whose remote outcome is unknown.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import type { Message, ToolCall, ToolResult } from "../core/types.js";

const LEDGER_STALE_LOCK_MS = 30_000;
const LEDGER_LOCK_TIMEOUT_MS = 10_000;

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
  readonly status: "running" | "waiting_human_approval" | "completed" | "rejected";
  readonly messages: readonly Message[];
  readonly pendingToolCall?: ToolCall;
  readonly pendingReason?: string;
  readonly completedEffects: Record<string, ToolResult>;
  readonly updatedAt: string;
}

export class FileCheckpointStore {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = path.resolve(dir);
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

  private effectKeyHash(compositeKey: string): string {
    return createHash("sha256").update(compositeKey).digest("hex");
  }

  private effectRecordPath(compositeKey: string): string {
    return path.join(this.dir, `v2.effect.${this.effectKeyHash(compositeKey)}.json`);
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

  async loadEffectRecord(compositeKey: string): Promise<IdempotentEffectRecord | null> {
    try {
      const raw = await readFile(this.effectRecordPath(compositeKey), "utf8");
      return JSON.parse(raw) as IdempotentEffectRecord;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  async saveEffectRecord(compositeKey: string, record: IdempotentEffectRecord): Promise<void> {
    await this.atomicWriteJson(this.effectRecordPath(compositeKey), record);
  }

  async deleteEffectRecord(compositeKey: string): Promise<void> {
    await unlink(this.effectRecordPath(compositeKey)).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
    });
  }

  private async withFileLock<T>(lockPath: string, label: string, fn: () => Promise<T>): Promise<T> {
    return withLocalFifoLock(lockPath, async () => {
      await mkdir(this.dir, { recursive: true });
      const token = `${process.pid}:${randomUUID()}`;
      const deadline = Date.now() + LEDGER_LOCK_TIMEOUT_MS;
      let delayMs = 4;

      while (true) {
        try {
          const handle = await open(lockPath, "wx");
          try {
            await handle.writeFile(token, "utf8");
          } finally {
            await handle.close();
          }
          break;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
          try {
            const info = await stat(lockPath);
            if (Date.now() - info.mtimeMs > LEDGER_STALE_LOCK_MS) {
              await unlink(lockPath).catch(() => undefined);
              continue;
            }
          } catch {
            continue;
          }
          if (Date.now() >= deadline) {
            throw new Error(`Timed out acquiring durable lock for "${label}"`);
          }
          await new Promise((r) => setTimeout(r, delayMs));
          delayMs = Math.min(delayMs * 2, 40);
        }
      }

      try {
        return await fn();
      } finally {
        const current = await readFile(lockPath, "utf8").catch(() => "");
        if (current === token) {
          await unlink(lockPath).catch(() => undefined);
        }
      }
    });
  }

  async withEffectLock<T>(compositeKey: string, fn: () => Promise<T>): Promise<T> {
    const lockPath = path.join(this.dir, `v2.effect.${this.effectKeyHash(compositeKey)}.lock`);
    return this.withFileLock(lockPath, compositeKey, fn);
  }

  /** Serializes read-modify-write updates to a single session checkpoint file across processes. */
  async recordCompletedEffectOnSession(
    fallbackCheckpoint: SessionCheckpoint,
    idempotencyKey: string,
    result: ToolResult
  ): Promise<SessionCheckpoint> {
    const encoded = Buffer.from(fallbackCheckpoint.sessionId, "utf8").toString("hex");
    const lockPath = path.join(this.dir, `v2.session.${encoded}.lock`);
    return this.withFileLock(lockPath, `session:${fallbackCheckpoint.sessionId}`, async () => {
      const latest = (await this.load(fallbackCheckpoint.sessionId)) ?? fallbackCheckpoint;
      const updated: SessionCheckpoint = {
        ...latest,
        completedEffects: {
          ...latest.completedEffects,
          [idempotencyKey]: result,
        },
        updatedAt: new Date().toISOString(),
      };
      await this.save(updated);
      return updated;
    });
  }
}

export interface ExecuteIdempotentEffectOptions {
  /** Tenant namespace for cross-session uniqueness (default: `"default"`). */
  readonly tenantId?: string;
  /**
   * Downstream reconciliation probe invoked when a prior attempt crashed after writing
   * a `"pending"` intent (outcome unknown). Returning a non-null `ToolResult` adopts the
   * remote receipt without re-executing `effectFn()`.
   */
  readonly reconcile?: () => Promise<ToolResult | null>;
}

/**
 * Executes a side-effecting tool with cross-session `(tenantId, idempotencyKey)` locking,
 * write-ahead `"pending"` intent logging, optional downstream reconciliation on crash recovery,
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
  const compositeKey = `${tenantId}::${idempotencyKey}`;

  return store.withEffectLock(compositeKey, async () => {
    const existingRecord = await store.loadEffectRecord(compositeKey);

    // 1. Check cross-session effect ledger first, then legacy checkpoint-local map for compatibility.
    if (existingRecord?.status === "succeeded" && existingRecord.result) {
      const latest = (await store.load(fallbackCheckpoint.sessionId)) ?? fallbackCheckpoint;
      const synced =
        latest.completedEffects[idempotencyKey] !== undefined
          ? latest
          : await store.recordCompletedEffectOnSession(
              fallbackCheckpoint,
              idempotencyKey,
              existingRecord.result
            );
      return { result: existingRecord.result, replayed: true, checkpoint: synced };
    }

    const initialCp = (await store.load(fallbackCheckpoint.sessionId)) ?? fallbackCheckpoint;
    const legacyCached = initialCp.completedEffects[idempotencyKey];
    if (legacyCached && !legacyCached.isError) {
      return { result: legacyCached, replayed: true, checkpoint: initialCp };
    }

    // 2. If a prior attempt crashed in the dual-write window (`status === "pending"`),
    //    query downstream via `reconcile()` BEFORE risking a duplicate remote call!
    if (existingRecord?.status === "pending") {
      if (options.reconcile) {
        const remoteReceipt = await options.reconcile();
        if (remoteReceipt && !remoteReceipt.isError) {
          await store.saveEffectRecord(compositeKey, {
            tenantId,
            idempotencyKey,
            sessionId: initialCp.sessionId,
            status: "succeeded",
            result: remoteReceipt,
            updatedAt: new Date().toISOString(),
          });
          const updated = await store.recordCompletedEffectOnSession(
            fallbackCheckpoint,
            idempotencyKey,
            remoteReceipt
          );
          return { result: remoteReceipt, replayed: true, reconciled: true, checkpoint: updated };
        }
      } else {
        throw new Error(
          `Idempotent effect "${idempotencyKey}" has an unresolved "pending" intent from a prior crash; supply reconcile() to verify downstream outcome before retrying.`
        );
      }
    }

    // 3. Persist write-ahead `"pending"` intent BEFORE invoking the external effect.
    //    If `effectFn()` throws (e.g., crash or unknown network outcome), `"pending"` stays
    //    on disk so recovery must reconcile before retrying.
    await store.saveEffectRecord(compositeKey, {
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
      await store.deleteEffectRecord(compositeKey);
      const latest = (await store.load(fallbackCheckpoint.sessionId)) ?? fallbackCheckpoint;
      return { result: freshResult, replayed: false, checkpoint: latest };
    }

    // 5. Commit `"succeeded"` receipt to cross-session effect store AND session checkpoint
    //    under a short per-session lock so concurrent keys never clobber each other!
    await store.saveEffectRecord(compositeKey, {
      tenantId,
      idempotencyKey,
      sessionId: initialCp.sessionId,
      status: "succeeded",
      result: freshResult,
      updatedAt: new Date().toISOString(),
    });

    const updated = await store.recordCompletedEffectOnSession(
      fallbackCheckpoint,
      idempotencyKey,
      freshResult
    );
    return { result: freshResult, replayed: false, checkpoint: updated };
  });
}

const processLockQueues = new Map<string, Promise<void>>();

/**
 * Guarantees deterministic FIFO lock acquisition among concurrent in-process callers
 * before touching the cross-process filesystem lock (`O_CREAT|O_EXCL`).
 */
async function withLocalFifoLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  const prev = processLockQueues.get(lockPath) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => current);
  processLockQueues.set(lockPath, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (processLockQueues.get(lockPath) === tail) {
      processLockQueues.delete(lockPath);
    }
  }
}
