/**
 * Cross-Process Advisory File Lock with In-Process FIFO Queue, Heartbeat Lease Renewal,
 * Owner PID Liveness Verification, and Race-Free Dead-Lock Reclamation (Ch08).
 *
 * Single-host POSIX filesystem contract:
 * 1. In-process callers targeting the same `lockPath` serialize in deterministic FIFO order
 *    before touching the filesystem.
 * 2. Acquisition writes full JSON owner metadata (`pid`, `host`, `token`) to a unique temp file
 *    and publishes it atomically via `link(tmp, lockPath)` (`EEXIST` on contention), so no
 *    contender can ever observe a zero-byte half-written lock file.
 * 3. While the holder runs, an unref'd heartbeat interval refreshes the lock's `mtime` via
 *    `utimes`. Even if the holder's event loop pauses beyond `staleLockMs`, contenders on the
 *    same host verify `process.kill(pid, 0)` and NEVER steal a lock from a live process.
 * 4. Dead locks (confirmed `ESRCH` on the same host, or expired foreign/corrupt locks) are
 *    reclaimed through a serialized `.reclaim` guard that re-verifies exact lock content
 *    before unlinking, preventing two contenders from unlinking a newly acquired lock.
 */

import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, stat, unlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface FileLockOptions {
  /** Age threshold for foreign/corrupt lock expiry and default heartbeat cadence (default: 30_000 ms). */
  readonly staleLockMs?: number;
  /** Maximum wait before failing closed with a timeout error (default: 15_000 ms). */
  readonly lockTimeoutMs?: number;
  /** Heartbeat `utimes` renewal period while holding the lock (default: min(5_000, staleLockMs / 3)). */
  readonly heartbeatIntervalMs?: number;
}

interface LockMetadata {
  readonly pid: number;
  readonly host: string;
  readonly token: string;
  readonly createdAt: number;
}

const DEFAULT_STALE_LOCK_MS = 30_000;
const DEFAULT_LOCK_TIMEOUT_MS = 15_000;
const HOSTNAME = os.hostname();

const processLockQueues = new Map<string, Promise<void>>();

/**
 * Guarantees deterministic FIFO lock acquisition among concurrent in-process callers
 * before touching the cross-process filesystem lock.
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

function parseLockMetadata(raw: string): LockMetadata | null {
  try {
    const parsed = JSON.parse(raw) as Partial<LockMetadata>;
    if (
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.host === "string" &&
      typeof parsed.token === "string" &&
      parsed.token.length > 0
    ) {
      return {
        pid: parsed.pid,
        host: parsed.host,
        token: parsed.token,
        createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
      };
    }
  } catch {
    // Legacy or corrupt lock file.
  }
  return null;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists under another UID; ONLY ESRCH confirms the PID is dead.
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Returns true ONLY when the lock is provably orphaned:
 * - Same host + valid PID: ONLY when `process.kill(pid, 0)` returns `ESRCH` (never while alive!).
 * - Foreign host or corrupt/legacy unparseable lock: ONLY when `age > staleLockMs`.
 */
function isLockProvablyDead(raw: string, mtimeMs: number, staleLockMs: number): boolean {
  const meta = parseLockMetadata(raw);
  if (meta && meta.host === HOSTNAME) {
    return !isPidAlive(meta.pid);
  }
  return Date.now() - mtimeMs > staleLockMs;
}

async function tryAtomicLinkLock(lockPath: string, payload: string): Promise<boolean> {
  const tmpPath = `${lockPath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
  try {
    await link(tmpPath, lockPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    throw err;
  } finally {
    await unlink(tmpPath).catch(() => undefined);
  }
}

async function tryReclaimDeadLock(
  lockPath: string,
  observedRaw: string,
  staleLockMs: number
): Promise<boolean> {
  const reclaimPath = `${lockPath}.reclaim`;
  const reclaimPayload = JSON.stringify({
    pid: process.pid,
    host: HOSTNAME,
    token: randomUUID(),
    createdAt: Date.now(),
  } satisfies LockMetadata);

  let acquiredReclaim = await tryAtomicLinkLock(reclaimPath, reclaimPayload);
  if (!acquiredReclaim) {
    // If a prior reclaimer itself died, clean up its dead `.reclaim` guard.
    try {
      const [rRaw, rInfo] = await Promise.all([readFile(reclaimPath, "utf8"), stat(reclaimPath)]);
      if (isLockProvablyDead(rRaw, rInfo.mtimeMs, staleLockMs)) {
        const latestReclaim = await readFile(reclaimPath, "utf8").catch(() => "");
        if (latestReclaim === rRaw) {
          await unlink(reclaimPath).catch(() => undefined);
        }
      }
    } catch {
      // Reclaim guard already gone.
    }
    acquiredReclaim = await tryAtomicLinkLock(reclaimPath, reclaimPayload);
    if (!acquiredReclaim) {
      return false;
    }
  }

  try {
    const [currentRaw, currentInfo] = await Promise.all([readFile(lockPath, "utf8"), stat(lockPath)]);
    if (currentRaw === observedRaw && isLockProvablyDead(currentRaw, currentInfo.mtimeMs, staleLockMs)) {
      await unlink(lockPath).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
      });
      return true;
    }
    return false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return true;
    }
    return false;
  } finally {
    const cur = await readFile(reclaimPath, "utf8").catch(() => "");
    if (cur === reclaimPayload) {
      await unlink(reclaimPath).catch(() => undefined);
    }
  }
}

export async function withCrossProcessFileLock<T>(
  lockPath: string,
  label: string,
  fn: () => Promise<T>,
  options: FileLockOptions = {}
): Promise<T> {
  const staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
  const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const heartbeatIntervalMs =
    options.heartbeatIntervalMs ?? Math.max(50, Math.min(5_000, Math.floor(staleLockMs / 3)));

  return withLocalFifoLock(lockPath, async () => {
    await mkdir(path.dirname(lockPath), { recursive: true });
    const payload = JSON.stringify({
      pid: process.pid,
      host: HOSTNAME,
      token: randomUUID(),
      createdAt: Date.now(),
    } satisfies LockMetadata);

    const deadline = Date.now() + lockTimeoutMs;
    let delayMs = 4;

    while (true) {
      if (await tryAtomicLinkLock(lockPath, payload)) {
        break;
      }

      try {
        const [raw, info] = await Promise.all([readFile(lockPath, "utf8"), stat(lockPath)]);
        if (isLockProvablyDead(raw, info.mtimeMs, staleLockMs)) {
          const reclaimed = await tryReclaimDeadLock(lockPath, raw, staleLockMs);
          if (reclaimed) {
            continue;
          }
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          continue;
        }
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring cross-process lock for "${label}"`);
      }
      await new Promise((r) => setTimeout(r, delayMs));
      delayMs = Math.min(delayMs * 2, 40);
    }

    let heartbeatInFlight = false;
    const heartbeatTimer = setInterval(() => {
      if (heartbeatInFlight) return;
      heartbeatInFlight = true;
      void (async () => {
        try {
          const current = await readFile(lockPath, "utf8").catch(() => "");
          if (current === payload) {
            const now = new Date();
            await utimes(lockPath, now, now).catch(() => undefined);
          }
        } finally {
          heartbeatInFlight = false;
        }
      })();
    }, heartbeatIntervalMs);
    heartbeatTimer.unref();

    try {
      return await fn();
    } finally {
      clearInterval(heartbeatTimer);
      const current = await readFile(lockPath, "utf8").catch(() => "");
      if (current === payload) {
        await unlink(lockPath).catch(() => undefined);
      }
    }
  });
}
