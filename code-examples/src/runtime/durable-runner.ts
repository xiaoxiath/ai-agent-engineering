/**
 * Durable Execution Primitives: Atomic Checkpoint Store & Cross-Session Idempotency Ledger (Ch08 & Ch16).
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
 * Builds a tenant-scoped checkpoint view:
 * - When `fallback` cleanly belongs to `tenantId` (`!fallbackTainted`), preserves `fallback`'s
 *   same-tenant `completedEffects`, `messages`, `pendingReason`, and `pendingToolCall`.
 * - When `fallback` belongs to a different tenant OR is an untagged legacy checkpoint tainted by
 *   foreign-tenant ledger entries (`fallbackTainted`), strips all foreign state cleanly.
 */
function buildIsolatedTenantCheckpoint(
  fallback: SessionCheckpoint,
  tenantId: string,
  options: {
    readonly fallbackTainted?: boolean;
    readonly completed?: { readonly key: string; readonly result: ToolResult };
  } = {}
): SessionCheckpoint {
  const preserveFallback =
    !options.fallbackTainted && (fallback.tenantId ?? "default") === tenantId;
  const completedEffects: Record<string, ToolResult> = {};
  const effectTenants: Record<string, string> = {};

  if (preserveFallback) {
    for (const key of Object.keys(fallback.completedEffects)) {
      const keyOwner =
        fallback.effectTenants && Object.hasOwn(fallback.effectTenants, key)
          ? fallback.effectTenants[key]
          : fallback.tenantId ?? "default";
      if (keyOwner === tenantId) {
        completedEffects[key] = fallback.completedEffects[key]!;
        effectTenants[key] = tenantId;
      }
    }
  }
  if (options.completed) {
    completedEffects[options.completed.key] = options.completed.result;
    effectTenants[options.completed.key] = tenantId;
  }

  return {
    sessionId: fallback.sessionId,
    tenantId,
    status: preserveFallback ? fallback.status : "running",
    messages: preserveFallback ? fallback.messages : [],
    pendingToolCall: preserveFallback ? fallback.pendingToolCall : undefined,
    pendingReason: preserveFallback ? fallback.pendingReason : undefined,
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

  private async listAllEffectRecords(): Promise<IdempotentEffectRecord[]> {
    let entries: string[];
    try {
      entries = await readdir(this.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const records: IdempotentEffectRecord[] = [];
    for (const name of entries) {
      if (!/^v[23]\.effect\.[0-9a-f]+\.json$/.test(name)) continue;
      try {
        const raw = await readFile(path.join(this.dir, name), "utf8");
        const parsed = JSON.parse(raw) as Partial<IdempotentEffectRecord>;
        if (
          typeof parsed.tenantId === "string" &&
          typeof parsed.idempotencyKey === "string" &&
          typeof parsed.sessionId === "string"
        ) {
          records.push(parsed as IdempotentEffectRecord);
        }
      } catch {
        // Ignore transient/unrelated files during scan.
      }
    }
    return records;
  }

  /**
   * Checks whether an untagged legacy checkpoint may contain foreign-tenant data (either via
   * another tenant's `v2/v3.effect` record for that `sessionId`, or for any key mirrored inside
   * `cp.completedEffects` across any session).
   */
  async isCheckpointTaintedByForeignTenant(
    cp: SessionCheckpoint,
    tenantId: string,
    targetKey?: string
  ): Promise<boolean> {
    if (cp.tenantId !== undefined) {
      return cp.tenantId !== tenantId;
    }
    if (tenantId !== "default") {
      return true;
    }
    if (cp.effectTenants) {
      for (const k of Object.keys(cp.effectTenants)) {
        if (cp.effectTenants[k] !== tenantId) return true;
      }
    }
    const records = await this.listAllEffectRecords();
    for (const rec of records) {
      if (rec.tenantId === tenantId) continue;
      if (rec.sessionId === cp.sessionId) return true;
      if (Object.hasOwn(cp.completedEffects, rec.idempotencyKey)) return true;
      if (targetKey !== undefined && rec.idempotencyKey === targetKey && Object.hasOwn(cp.completedEffects, targetKey)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Checks whether ANY `v2/v3.effect` ledger record across ANY session belongs to a foreign
   * tenant for `idempotencyKey`, preventing cross-session legacy replay misattribution.
   */
  async hasForeignEffectRecordForKey(idempotencyKey: string, tenantId: string): Promise<boolean> {
    const records = await this.listAllEffectRecords();
    return records.some((rec) => rec.idempotencyKey === idempotencyKey && rec.tenantId !== tenantId);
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
        const diskLatest = await this.load(fallbackCheckpoint.sessionId);
        if (diskLatest !== null) {
          const diskTainted = await this.isCheckpointTaintedByForeignTenant(
            diskLatest,
            tenantId,
            idempotencyKey
          );
          if (diskTainted) {
            const fallbackTainted =
              fallbackCheckpoint.tenantId === undefined ||
              (await this.isCheckpointTaintedByForeignTenant(
                fallbackCheckpoint,
                tenantId,
                idempotencyKey
              ));
            // Never overwrite or leak another tenant's session-local checkpoint state.
            return buildIsolatedTenantCheckpoint(fallbackCheckpoint, tenantId, {
              fallbackTainted,
              completed: { key: idempotencyKey, result },
            });
          }
          const updated: SessionCheckpoint = {
            ...diskLatest,
            completedEffects: {
              ...diskLatest.completedEffects,
              [idempotencyKey]: result,
            },
            effectTenants: {
              ...(diskLatest.effectTenants ?? {}),
              [idempotencyKey]: tenantId,
            },
            updatedAt: new Date().toISOString(),
          };
          await this.save(updated);
          return updated;
        }

        const fallbackTainted = await this.isCheckpointTaintedByForeignTenant(
          fallbackCheckpoint,
          tenantId,
          idempotencyKey
        );
        if (fallbackTainted) {
          return buildIsolatedTenantCheckpoint(fallbackCheckpoint, tenantId, {
            fallbackTainted: true,
            completed: { key: idempotencyKey, result },
          });
        }
        const updated: SessionCheckpoint = {
          ...fallbackCheckpoint,
          completedEffects: {
            ...fallbackCheckpoint.completedEffects,
            [idempotencyKey]: result,
          },
          effectTenants: {
            ...(fallbackCheckpoint.effectTenants ?? {}),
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

function isWellFormedToolResult(value: unknown): value is ToolResult {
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

function isValidSucceededReceipt(result: unknown): boolean {
  if (!isWellFormedToolResult(result)) return false;
  if (result.isError === true) return false;
  const meta = result.metadata;
  if (!meta) return true;
  if (meta.persistAsSucceededReceipt === false || meta.preservePendingIntent === true) {
    return false;
  }
  const outcome = meta.outcome;
  if (
    outcome === "quota_blocked" ||
    outcome === "unknown" ||
    outcome === "unknown_bucket" ||
    outcome === "failed"
  ) {
    return false;
  }
  return true;
}

function shouldPreservePendingIntent(result: unknown): boolean {
  // Malformed runtime results (e.g., `{}`, non-boolean `isError`, invalid `metadata`)
  // cannot prove non-execution -> fail-closed by keeping `"pending"` intact!
  if (!isWellFormedToolResult(result)) return true;
  return (
    result.metadata?.preservePendingIntent === true ||
    result.metadata?.outcome === "unknown"
  );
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
    const diskOwnedCleanly =
      diskCp !== null &&
      !(await store.isCheckpointTaintedByForeignTenant(diskCp, tenantId, idempotencyKey));

    // 1. Authoritative cross-session effect ledger (`v3.effect` / verified legacy `v2.effect`):
    //    check `"succeeded"` AND `"pending"` BEFORE any legacy checkpoint fallback!
    if (existingRecord?.status === "succeeded") {
      const existingResult = existingRecord.result;
      if (!existingResult || !isValidSucceededReceipt(existingResult)) {
        throw new Error(
          `Corrupted or non-persistent succeeded receipt for idempotent effect "${idempotencyKey}"; refusing to replay fail-closed.`
        );
      }
      const synced =
        diskOwnedCleanly && Object.hasOwn(diskCp.completedEffects, idempotencyKey)
          ? diskCp
          : await store.recordCompletedEffectOnSession(
              fallbackCheckpoint,
              tenantId,
              idempotencyKey,
              existingResult
            );
      return { result: existingResult, replayed: true, checkpoint: synced };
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
        if (!isValidSucceededReceipt(remoteReceipt)) {
          // Reconciliation failed, soft-rejected, or indeterminate -> keep `"pending"` intact and NEVER re-execute!
          const detail =
            remoteReceipt && typeof remoteReceipt === "object" && typeof (remoteReceipt as { output?: unknown }).output === "string"
              ? (remoteReceipt as { output: string }).output
              : "malformed receipt";
          throw new Error(
            `Reconciliation failed (no valid succeeded receipt) for pending idempotent effect "${idempotencyKey}": ${detail}; keeping "pending" and refusing to re-execute.`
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
    //    NEVER read from or return a disk checkpoint tainted by a foreign tenant; use `Object.hasOwn()`
    //    to prevent prototype-key hits (`"constructor"`, `"toString"`).
    const cleanFallbackForLegacy =
      fallbackCheckpoint.tenantId === tenantId
        ? fallbackCheckpoint
        : diskCp === null &&
            !(await store.isCheckpointTaintedByForeignTenant(
              fallbackCheckpoint,
              tenantId,
              idempotencyKey
            ))
          ? fallbackCheckpoint
          : null;
    const legacySource =
      diskCp !== null ? (diskOwnedCleanly ? diskCp : cleanFallbackForLegacy) : cleanFallbackForLegacy;

    if (
      existingRecord === null &&
      legacySource !== null &&
      Object.hasOwn(legacySource.completedEffects, idempotencyKey)
    ) {
      const hasExplicitTag =
        legacySource.effectTenants !== undefined &&
        Object.hasOwn(legacySource.effectTenants, idempotencyKey);
      const explicitOwner = hasExplicitTag
        ? legacySource.effectTenants![idempotencyKey]
        : legacySource.tenantId;
      let canTrustLegacy = false;
      if (explicitOwner !== undefined) {
        canTrustLegacy = explicitOwner === tenantId;
      } else if (tenantId === "default") {
        canTrustLegacy = !(await store.hasForeignEffectRecordForKey(idempotencyKey, tenantId));
      }
      if (canTrustLegacy) {
        const legacyCached = legacySource.completedEffects[idempotencyKey];
        if (legacyCached && isValidSucceededReceipt(legacyCached)) {
          return { result: legacyCached, replayed: true, checkpoint: legacySource };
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

    // 5. Non-success outcomes split strictly into two safety classes:
    //    - Indeterminate (`unknown` / `preservePendingIntent: true`): KEEP `"pending"` on disk
    //      so subsequent attempts MUST reconcile before retrying (prevents double execution).
    //    - Confirmed non-execution (`isError: true` or soft-reject `quota_blocked`): clear
    //      `"pending"` without writing `"succeeded"`, preserving same-tenant history safely.
    if (!isValidSucceededReceipt(freshResult)) {
      if (!shouldPreservePendingIntent(freshResult)) {
        await store.deleteEffectRecord(tenantId, idempotencyKey);
      }
      const latest = await store.load(fallbackCheckpoint.sessionId);
      const latestTainted =
        latest !== null &&
        (await store.isCheckpointTaintedByForeignTenant(latest, tenantId, idempotencyKey));
      if (latest !== null && !latestTainted) {
        return { result: freshResult, replayed: false, checkpoint: latest };
      }
      const fallbackTainted =
        (latestTainted && fallbackCheckpoint.tenantId === undefined) ||
        (await store.isCheckpointTaintedByForeignTenant(
          fallbackCheckpoint,
          tenantId,
          idempotencyKey
        ));
      const safeCheckpoint = buildIsolatedTenantCheckpoint(fallbackCheckpoint, tenantId, {
        fallbackTainted,
      });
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

export type RemoteRevision =
  | { readonly kind: "known"; readonly revision: string; readonly healthy?: boolean }
  | { readonly kind: "absent" }
  | { readonly kind: "unknown" };

export type PreviousRevisionOutcome = "none" | "succeeded" | "rejected" | "unknown";

export type RevisionAction = "reuse" | "apply" | "reconcile";

/**
 * Pure decision helper for stateful deployment/config revisions (Ch08/Ch11).
 *
 * Separates "revision A succeeded once in history" from "the remote target currently serves
 * healthy revision A" — preventing A -> B(failed/succeeded) -> A idempotency cache drift.
 */
export function decideRevisionAction(
  desired: string,
  remote: RemoteRevision,
  previousOutcome: PreviousRevisionOutcome
): RevisionAction {
  if (typeof desired !== "string" || desired.trim().length === 0) {
    throw new Error("desired revision must be a non-empty string.");
  }
  if (previousOutcome === "unknown" || remote.kind === "unknown") {
    return "reconcile";
  }
  if (remote.kind === "absent") {
    return "apply";
  }
  if (typeof remote.revision !== "string" || remote.revision.trim().length === 0) {
    // Malformed remote revision observation: reconcile rather than blindly applying or reusing.
    return "reconcile";
  }
  if (remote.revision !== desired) {
    return "apply";
  }
  if (remote.healthy === false || previousOutcome === "rejected") {
    return "reconcile";
  }
  if (previousOutcome === "succeeded" && remote.healthy === true) {
    return "reuse";
  }
  return "reconcile";
}
