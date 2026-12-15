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
 * - **Upgrade precondition (local filesystem store)**: upgrading an existing local `stateDir` from
 *   legacy `v1`/`v2.effect` format to `v3.effect` + Lamport Bakery locking requires a **stop-the-world
 *   quiesce** (drain and stop legacy workers before starting v3 workers). Mixed-version concurrent
 *   writers against the same local directory are unsupported (v3 fails closed if a live legacy
 *   `v2.effect.*.lock` holder is detected); zero-downtime rolling upgrades require a shared transactional
 *   database (`infra/schema.sql`) or distributed durable engine (Temporal / Restate).
 * - Distinguishes `"pending"` (intent written before external call), `"succeeded"` (replayable),
 *   and transient failed attempts (`isError: true` is NOT permanently cached so retries can succeed).
 * - Becomes **effectively-once end-to-end** ONLY when the downstream payment/API service also
 *   honors the same business `idempotencyKey` AND recovery runs `reconcile()` when a crash leaves
 *   a `"pending"` intent whose remote outcome is unknown (if `reconcile()` fails or returns
 *   `isError: true`, recovery fails closed without re-executing `effectFn()`).
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, unlink } from "node:fs/promises";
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

function isLocalPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Builds a strictly tenant-isolated checkpoint view so a cross-tenant call on the same
 * `sessionId` NEVER inherits or leaks another tenant's `tenantId`, `messages`, `pendingReason`,
 * `pendingToolCall`, or `completedEffects` across success, replay, or `isError` branches.
 */
function buildIsolatedTenantCheckpoint(
  fallback: SessionCheckpoint,
  tenantId: string,
  completed?: { readonly key: string; readonly result: ToolResult }
): SessionCheckpoint {
  const fallbackMatchesTenant = (fallback.tenantId ?? "default") === tenantId;
  const completedEffects: Record<string, ToolResult> = {};
  const effectTenants: Record<string, string> = {};
  if (completed) {
    completedEffects[completed.key] = completed.result;
    effectTenants[completed.key] = tenantId;
  }
  return {
    sessionId: fallback.sessionId,
    tenantId,
    status: fallbackMatchesTenant ? fallback.status : "running",
    messages: fallbackMatchesTenant ? fallback.messages : [],
    pendingToolCall: fallbackMatchesTenant ? fallback.pendingToolCall : undefined,
    pendingReason: fallbackMatchesTenant ? fallback.pendingReason : undefined,
    completedEffects,
    effectTenants,
    updatedAt: new Date().toISOString(),
  };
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

  private legacyV2EffectLockPath(tenantId: string, idempotencyKey: string): string {
    return path.join(
      this.dir,
      `v2.effect.${this.hashKey(encodeLegacyV2ScopeKey(tenantId, idempotencyKey))}.lock`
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

  /**
   * Detects whether another tenant already owns a `v2.effect` / `v3.effect` record for the same
   * `(sessionId, idempotencyKey)`, preventing an untagged legacy checkpoint from misattributing
   * another tenant's mirrored `completedEffects` entry to `"default"`.
   */
  async hasForeignEffectRecordForSession(
    sessionId: string,
    idempotencyKey: string,
    tenantId: string
  ): Promise<boolean> {
    let entries: string[];
    try {
      entries = await readdir(this.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
    for (const name of entries) {
      if (!/^v[23]\.effect\.[0-9a-f]+\.json$/.test(name)) continue;
      try {
        const raw = await readFile(path.join(this.dir, name), "utf8");
        const parsed = JSON.parse(raw) as Partial<IdempotentEffectRecord>;
        if (
          parsed.sessionId === sessionId &&
          parsed.idempotencyKey === idempotencyKey &&
          typeof parsed.tenantId === "string" &&
          parsed.tenantId !== tenantId
        ) {
          return true;
        }
      } catch {
        // Ignore transient/unrelated entries during scan.
      }
    }
    return false;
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

  private async assertNoLiveLegacyV2Lock(tenantId: string, idempotencyKey: string): Promise<void> {
    const legacyLock = this.legacyV2EffectLockPath(tenantId, idempotencyKey);
    let raw: string;
    try {
      raw = await readFile(legacyLock, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    const pidMatch = /^(\d+):/.exec(raw.trim());
    const legacyPid = pidMatch ? Number(pidMatch[1]) : NaN;
    if (!Number.isInteger(legacyPid) || legacyPid <= 0 || isLocalPidAlive(legacyPid)) {
      throw new Error(
        `Mixed-version concurrent execution detected for "${idempotencyKey}": active legacy v2 lock present. Quiesce/stop legacy workers before starting v3 workers on the same stateDir.`
      );
    }
  }

  async withEffectLock<T>(tenantId: string, idempotencyKey: string, fn: () => Promise<T>): Promise<T> {
    const scopeKey = encodeEffectScopeKey(tenantId, idempotencyKey);
    const lockPath = path.join(this.dir, `v3.effect.${this.hashKey(scopeKey)}.lock`);
    return withCrossProcessFileLock(
      lockPath,
      scopeKey,
      async () => {
        await this.assertNoLiveLegacyV2Lock(tenantId, idempotencyKey);
        return fn();
      },
      this.lockOptions
    );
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
          // Never write into or inherit another tenant's session-local checkpoint state.
          return buildIsolatedTenantCheckpoint(fallbackCheckpoint, tenantId, {
            key: idempotencyKey,
            result,
          });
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
    const diskCp = await store.load(fallbackCheckpoint.sessionId);
    const initialCp = diskCp ?? fallbackCheckpoint;
    const diskBelongsToTenant = diskCp !== null && (diskCp.tenantId ?? "default") === tenantId;

    // 1. Authoritative cross-session effect ledger (`v3.effect` / verified legacy `v2.effect`):
    //    check `"succeeded"` AND `"pending"` BEFORE any legacy checkpoint fallback!
    if (existingRecord?.status === "succeeded" && existingRecord.result) {
      const synced =
        diskBelongsToTenant && Object.hasOwn(diskCp.completedEffects, idempotencyKey)
          ? diskCp
          : await store.recordCompletedEffectOnSession(
              fallbackCheckpoint,
              tenantId,
              idempotencyKey,
              existingRecord.result
            );
      return { result: existingRecord.result, replayed: true, checkpoint: synced };
    }

    // 2. Pending intent MUST ALWAYS be reconciled BEFORE touching legacy checkpoint fallbacks!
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

    // 3. Legacy session-local checkpoint fallback (ONLY when no v2/v3 ledger record exists):
    //    use `Object.hasOwn()` to prevent prototype-key hits (`"constructor"`, `"toString"`),
    //    and refuse untagged legacy entries if another tenant already owns a ledger record for it.
    if (existingRecord === null && Object.hasOwn(initialCp.completedEffects, idempotencyKey)) {
      const hasExplicitTag =
        initialCp.effectTenants !== undefined && Object.hasOwn(initialCp.effectTenants, idempotencyKey);
      const explicitOwner = hasExplicitTag ? initialCp.effectTenants![idempotencyKey] : initialCp.tenantId;
      let canTrustLegacy = false;
      if (explicitOwner !== undefined) {
        canTrustLegacy = explicitOwner === tenantId;
      } else if (tenantId === "default") {
        canTrustLegacy = !(await store.hasForeignEffectRecordForSession(
          initialCp.sessionId,
          idempotencyKey,
          tenantId
        ));
      }
      if (canTrustLegacy) {
        const legacyCached = initialCp.completedEffects[idempotencyKey];
        if (legacyCached && !legacyCached.isError) {
          return { result: legacyCached, replayed: true, checkpoint: initialCp };
        }
      }
    }

    // 4. Persist write-ahead `"pending"` intent BEFORE invoking the external effect.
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

    // 5. Structured tool-reported failure (`isError: true`): clear `"pending"` intent and
    //    do NOT poison `completedEffects` (or leak another tenant's checkpoint state) so callers can retry!
    if (freshResult.isError) {
      await store.deleteEffectRecord(tenantId, idempotencyKey);
      const latest = await store.load(fallbackCheckpoint.sessionId);
      const safeCheckpoint =
        latest !== null && (latest.tenantId ?? "default") === tenantId
          ? latest
          : buildIsolatedTenantCheckpoint(fallbackCheckpoint, tenantId);
      return { result: freshResult, replayed: false, checkpoint: safeCheckpoint };
    }

    // 6. Commit `"succeeded"` receipt to cross-session effect store AND session checkpoint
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
