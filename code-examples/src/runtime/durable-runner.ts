/**
 * Durable Execution Primitives: Atomic Checkpoint Store & Local Idempotency Journal (Ch08 & Ch14).
 *
 * Delivery semantics (precise distributed-systems contract):
 * - Locally provides **at-least-once execution with serialized deduplication** backed by
 *   atomic temp-file + fsync + rename checkpoints (fail-closed on corrupt JSON).
 * - Becomes **effectively-once end-to-end** when the downstream payment/API service also
 *   honors the same business `idempotencyKey` (covering the dual-write crash window).
 */

import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type { Message, ToolCall, ToolResult } from "../core/types.js";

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

  private pathFor(sessionId: string): string {
    const encoded = Buffer.from(sessionId, "utf8").toString("hex");
    // `v2.` prefix contains `.` (outside base64url), guaranteeing disjointness from legacy files.
    return path.join(this.dir, `v2.${encoded}.checkpoint.json`);
  }

  private legacyPathFor(sessionId: string): string {
    const encoded = Buffer.from(sessionId, "utf8").toString("base64url");
    return path.join(this.dir, `${encoded}.checkpoint.json`);
  }

  /** Atomic write: write to temp file, flush to disk (`sync`), then atomically rename. */
  async save(cp: SessionCheckpoint): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const target = this.pathFor(cp.sessionId);
    const tmp = `${target}.${randomUUID()}.tmp`;
    const handle = await open(tmp, "w");
    try {
      await handle.writeFile(JSON.stringify(cp, null, 2), "utf8");
      await handle.sync();
    } catch (err) {
      await handle.close();
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
    await handle.close();
    await rename(tmp, target);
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
}

const inflightLocks = new Map<string, Promise<unknown>>();

/**
 * Serializes concurrent checkpoint updates per `sessionId`, reloads the latest
 * persisted checkpoint from disk before deciding, and replays cached outcomes cleanly.
 * Note: For multi-host clusters, replace this in-process lock with a DB transaction/unique key.
 */
export async function executeIdempotentEffect(
  store: FileCheckpointStore,
  fallbackCheckpoint: SessionCheckpoint,
  idempotencyKey: string,
  effectFn: () => Promise<ToolResult>
): Promise<{
  readonly result: ToolResult;
  readonly replayed: boolean;
  readonly checkpoint: SessionCheckpoint;
}> {
  const lockKey = fallbackCheckpoint.sessionId;
  const prev = inflightLocks.get(lockKey) ?? Promise.resolve();

  const run = prev.then(async () => {
    const latest = (await store.load(fallbackCheckpoint.sessionId)) ?? fallbackCheckpoint;
    const cached = latest.completedEffects[idempotencyKey];
    if (cached) {
      return { result: cached, replayed: true, checkpoint: latest };
    }

    const freshResult = await effectFn();
    const updated: SessionCheckpoint = {
      ...latest,
      completedEffects: {
        ...latest.completedEffects,
        [idempotencyKey]: freshResult,
      },
      updatedAt: new Date().toISOString(),
    };
    await store.save(updated);
    return { result: freshResult, replayed: false, checkpoint: updated };
  });

  inflightLocks.set(
    lockKey,
    run.catch(() => undefined)
  );
  return run;
}
