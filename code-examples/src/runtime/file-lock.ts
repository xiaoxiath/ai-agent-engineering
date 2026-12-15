/**
 * Cross-Process Advisory File Lock via POSIX Lamport Bakery Protocol (Ch08).
 *
 * Single-host POSIX filesystem guarantees (zero `unlink` TOCTOU race):
 * 1. In-process callers targeting the same `lockPath` serialize in deterministic FIFO order
 *    before touching the filesystem.
 * 2. Every acquisition operates inside a dedicated directory `${lockPath}.d` using unique
 *    UUID-named files (`choosing.<pid>.<uuid>` and `<seq>.<pid>.<uuid>.ticket`), published
 *    atomically from a temp file outside the directory via `link(tmp, dest)` so no contender
 *    can ever observe a zero-byte half-written file.
 * 3. **Why this eliminates the classic `unlink` TOCTOU race**: no live process EVER creates a
 *    file reusing another process's UUID filename. Even if Process A pauses arbitrarily long
 *    right before unlinking a dead process's stale ticket, waking up later can NEVER delete
 *    any live process's lock file.
 * 4. **Lamport Bakery mutual exclusion** (with two-pass `readdir` to eliminate directory scan
 *    non-atomicity):
 *    - Publish `choosing` -> scan existing tickets and pick `mySeq = maxSeq + 1` -> publish
 *      `myTicket` -> remove own `choosing`.
 *    - Wait until two consecutive directory scans observe no live `choosing.*` and no live
 *      ticket strictly smaller than `(mySeq, myName)`.
 * 5. **Live-holder safety**: on the same host, liveness is verified with `process.kill(pid, 0)`.
 *    A live holder is NEVER preempted even if its event loop freezes beyond `staleLockMs`;
 *    confirmed dead holders (`ESRCH`) are immediately ignored and safely garbage-collected.
 */

import { randomUUID } from "node:crypto";
import { link, mkdir, readdir, readFile, stat, unlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface FileLockOptions {
  /** Age threshold for foreign-host/corrupt file expiry and default heartbeat cadence (default: 30_000 ms). */
  readonly staleLockMs?: number;
  /** Maximum wait before failing closed with a timeout error (default: 15_000 ms). */
  readonly lockTimeoutMs?: number;
  /** Heartbeat `utimes` renewal period while holding/waiting on the lock (default: min(5_000, staleLockMs / 3)). */
  readonly heartbeatIntervalMs?: number;
}

interface LockMetadata {
  readonly pid: number;
  readonly host: string;
  readonly token: string;
  readonly createdAt: number;
}

interface ParsedTicketName {
  readonly seq: number;
  readonly filename: string;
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
    // Corrupt/unparseable lock file.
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
 * Checks whether a unique UUID-named lock entry is still owned by a live process.
 * Returns `false` if the file vanished (`ENOENT`) or its owner is confirmed dead (`ESRCH` on
 * the same host, or expired beyond `staleLockMs` for foreign/corrupt entries), lazily removing
 * confirmed dead UUID-named entries with zero risk of colliding with any live filename.
 */
async function isEntryAlive(filePath: string, staleLockMs: number): Promise<boolean> {
  let raw: string;
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    [raw, info] = await Promise.all([readFile(filePath, "utf8"), stat(filePath)]);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw err;
  }

  const meta = parseLockMetadata(raw);
  const dead =
    meta && meta.host === HOSTNAME
      ? !isPidAlive(meta.pid)
      : Date.now() - info.mtimeMs > staleLockMs;

  if (dead) {
    // Safe: filename embeds a unique UUIDv4, so no live contender will ever reuse this path.
    await unlink(filePath).catch(() => undefined);
    return false;
  }
  return true;
}

function parseTicketName(filename: string): ParsedTicketName | null {
  if (!filename.endsWith(".ticket")) return null;
  const dotIdx = filename.indexOf(".");
  if (dotIdx <= 0) return null;
  const seq = Number(filename.slice(0, dotIdx));
  if (!Number.isSafeInteger(seq) || seq <= 0) return null;
  return { seq, filename };
}

function compareTickets(a: ParsedTicketName, b: ParsedTicketName): number {
  if (a.seq !== b.seq) return a.seq - b.seq;
  return a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0;
}

async function publishAtomicFile(tmpParentDir: string, destPath: string, payload: string): Promise<void> {
  const tmpPath = path.join(tmpParentDir, `.locktmp.${process.pid}.${randomUUID()}`);
  await writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
  try {
    await link(tmpPath, destPath);
  } finally {
    await unlink(tmpPath).catch(() => undefined);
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
    const parentDir = path.dirname(lockPath);
    const lockDir = `${lockPath}.d`;
    await mkdir(lockDir, { recursive: true });

    const token = randomUUID();
    const payload = JSON.stringify({
      pid: process.pid,
      host: HOSTNAME,
      token,
      createdAt: Date.now(),
    } satisfies LockMetadata);

    const choosingName = `choosing.${process.pid}.${token}`;
    const choosingPath = path.join(lockDir, choosingName);
    let myTicketName: string | undefined;
    let myTicketPath: string | undefined;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

    try {
      // Phase 1: Announce choosing before scanning existing sequence numbers.
      await publishAtomicFile(parentDir, choosingPath, payload);

      // Phase 2: Pick strictly higher ticket sequence number than any currently visible ticket.
      const initialEntries = await readdir(lockDir);
      let maxSeq = 0;
      for (const name of initialEntries) {
        const parsed = parseTicketName(name);
        if (parsed && parsed.seq > maxSeq) {
          maxSeq = parsed.seq;
        }
      }
      const mySeq = maxSeq + 1;
      myTicketName = `${String(mySeq).padStart(12, "0")}.${process.pid}.${token}.ticket`;
      myTicketPath = path.join(lockDir, myTicketName);
      const myTicket: ParsedTicketName = { seq: mySeq, filename: myTicketName };

      // Phase 3: Publish our ticket atomically, then remove our choosing marker.
      await publishAtomicFile(parentDir, myTicketPath, payload);
      await unlink(choosingPath).catch(() => undefined);

      // Start heartbeat to keep our ticket's mtime fresh across long waits/critical sections.
      let heartbeatInFlight = false;
      const ticketPathForTimer = myTicketPath;
      heartbeatTimer = setInterval(() => {
        if (heartbeatInFlight) return;
        heartbeatInFlight = true;
        void (async () => {
          try {
            const now = new Date();
            await utimes(ticketPathForTimer, now, now).catch(() => undefined);
          } finally {
            heartbeatInFlight = false;
          }
        })();
      }, heartbeatIntervalMs);
      heartbeatTimer.unref();

      // Phase 4: Wait until two consecutive directory scans observe no live choosing marker
      // and no live ticket strictly smaller than `myTicket`.
      const deadline = Date.now() + lockTimeoutMs;
      let delayMs = 4;

      while (true) {
        const scan1 = await readdir(lockDir);
        let blocked = false;

        for (const name of scan1) {
          if (name.startsWith("choosing.") && name !== choosingName) {
            if (await isEntryAlive(path.join(lockDir, name), staleLockMs)) {
              blocked = true;
              break;
            }
          }
        }

        if (!blocked) {
          const scan2 = await readdir(lockDir);
          const union = new Set<string>([...scan1, ...scan2]);

          for (const name of union) {
            if (name === myTicketName || name === choosingName) continue;
            if (name.startsWith("choosing.")) {
              if (await isEntryAlive(path.join(lockDir, name), staleLockMs)) {
                blocked = true;
                break;
              }
              continue;
            }
            const parsed = parseTicketName(name);
            if (parsed && compareTickets(parsed, myTicket) < 0) {
              if (await isEntryAlive(path.join(lockDir, name), staleLockMs)) {
                blocked = true;
                break;
              }
            }
          }
        }

        if (!blocked) {
          break;
        }

        if (Date.now() >= deadline) {
          throw new Error(`Timed out acquiring cross-process lock for "${label}"`);
        }
        await new Promise((r) => setTimeout(r, delayMs));
        delayMs = Math.min(delayMs * 2, 40);
      }

      // Phase 5: Execute critical section under exclusive mutual exclusion.
      return await fn();
    } finally {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
      }
      // Clean up ONLY our own unique UUID-named files.
      await unlink(choosingPath).catch(() => undefined);
      if (myTicketPath) {
        await unlink(myTicketPath).catch(() => undefined);
      }
    }
  });
}
