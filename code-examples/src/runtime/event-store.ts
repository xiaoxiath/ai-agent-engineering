/**
 * Append-Only JSONL Event Store for Event Auditing & Crash-Safe Replay (Ch08).
 *
 * Guarantees (single-host POSIX filesystem scope; multi-host clusters use PostgreSQL `infra/schema.sql`):
 * - Lossless lowercase hex filenames (immune to case-insensitive macOS/Windows collisions),
 *   with verified `sessionId`-checked fallback migration for legacy `base64url` logs
 * - Cross-instance & cross-process atomic file lock (`O_CREAT|O_EXCL`) around recovery + seq
 *   allocation + append, guaranteeing strictly increasing monotonic `seq` across concurrent writers
 * - Validates strict `seq` monotonicity on read/recovery; trims ONLY an unterminated torn
 *   trailing line (`!raw.endsWith("\n")`) atomically before new appends; fails loudly on corrupt records
 */

import { randomUUID } from "node:crypto";
import { appendFile, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type { AgentEvent } from "../core/events.js";
import { withCrossProcessFileLock, type FileLockOptions } from "./file-lock.js";

export interface StoredEnvelope {
  readonly seq: number;
  readonly event: AgentEvent;
}

export class JsonlEventStore {
  private readonly baseDir: string;
  private readonly lockOptions: FileLockOptions;
  private readonly seqMap = new Map<string, number>();
  private readonly writeChains = new Map<string, Promise<unknown>>();

  constructor(baseDir: string, lockOptions: FileLockOptions = {}) {
    this.baseDir = path.resolve(baseDir);
    this.lockOptions = lockOptions;
  }

  private fileFor(sessionId: string): string {
    const encoded = Buffer.from(sessionId, "utf8").toString("hex");
    // `v2.` prefix contains `.`, which is outside the base64url alphabet, making
    // canonical hex filenames mathematically disjoint from any legacy base64url file.
    return path.join(this.baseDir, `v2.${encoded}.events.jsonl`);
  }

  private legacyFileFor(sessionId: string): string {
    const encoded = Buffer.from(sessionId, "utf8").toString("base64url");
    return path.join(this.baseDir, `${encoded}.events.jsonl`);
  }

  private parseRawLog(
    sessionId: string,
    raw: string
  ): { readonly envelopes: StoredEnvelope[]; readonly validLines: string[]; readonly hadTornTail: boolean } {
    // Preserve exact newline termination: every index < rawLines.length - 1 ended with \n;
    // ONLY index === rawLines.length - 1 is an unterminated trailing fragment.
    const rawLines = raw.split(/\r?\n/);
    const envelopes: StoredEnvelope[] = [];
    const validLines: string[] = [];
    let hadTornTail = false;

    let prevSeq = 0;
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i]!;
      const isUnterminatedTail = i === rawLines.length - 1;
      if (line.trim().length === 0) continue;
      try {
        const parsed = JSON.parse(line) as StoredEnvelope;
        if (
          typeof parsed.seq !== "number" ||
          !Number.isInteger(parsed.seq) ||
          parsed.seq <= prevSeq
        ) {
          throw new Error(
            `Non-monotonic or invalid seq ${String(parsed.seq)} after ${prevSeq}`
          );
        }
        prevSeq = parsed.seq;
        envelopes.push(parsed);
        validLines.push(line);
      } catch (parseErr) {
        // Tolerate ONLY an unterminated partial last line from an abrupt crash.
        // Any newline-terminated invalid or non-monotonic record MUST fail loudly.
        if (isUnterminatedTail && parseErr instanceof SyntaxError) {
          hadTornTail = true;
          break;
        }
        throw new Error(
          `Corrupt event log for session "${sessionId}" at line ${i + 1}: ${
            parseErr instanceof Error ? parseErr.message : String(parseErr)
          }`
        );
      }
    }
    return { envelopes, validLines, hadTornTail };
  }

  private async readVerifiedRaw(sessionId: string): Promise<{ readonly raw: string; readonly fromLegacy: boolean } | null> {
    try {
      const raw = await readFile(this.fileFor(sessionId), "utf8");
      return { raw, fromLegacy: false };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }

    // Verified backward-compatible fallback for legacy `base64url` logs:
    // verify EVERY record's `event.sessionId` so mixed-ownership files are never migrated.
    try {
      const legacyRaw = await readFile(this.legacyFileFor(sessionId), "utf8");
      const parsed = this.parseRawLog(sessionId, legacyRaw);
      if (parsed.envelopes.length === 0) return null;
      const ownCount = parsed.envelopes.filter((env) => env.event.sessionId === sessionId).length;
      if (ownCount === 0) return null;
      if (ownCount !== parsed.envelopes.length) {
        throw new Error(
          `Mixed-session legacy event log detected for "${sessionId}"; refusing automatic migration.`
        );
      }
      return { raw: legacyRaw, fromLegacy: true };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  private async atomicWrite(target: string, content: string): Promise<void> {
    const tmp = `${target}.${randomUUID()}.tmp`;
    const handle = await open(tmp, "w");
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } catch (err) {
      await handle.close();
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
    await handle.close();
    await rename(tmp, target);
  }

  /** Recovers last valid seq and atomically trims any unterminated torn trailing line before new appends. */
  private async recoverSession(sessionId: string): Promise<number> {
    const found = await this.readVerifiedRaw(sessionId);
    if (!found) return 0;

    const { envelopes, validLines, hadTornTail } = this.parseRawLog(sessionId, found.raw);
    const missingFinalNewline = found.raw.length > 0 && !found.raw.endsWith("\n");
    if (found.fromLegacy || hadTornTail || missingFinalNewline) {
      const cleaned = validLines.length > 0 ? validLines.join("\n") + "\n" : "";
      await this.atomicWrite(this.fileFor(sessionId), cleaned);
    }

    return envelopes.length > 0 ? envelopes[envelopes.length - 1]!.seq : 0;
  }

  private async withSessionFileLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    await mkdir(this.baseDir, { recursive: true });
    const lockPath = `${this.fileFor(sessionId)}.lock`;
    return withCrossProcessFileLock(lockPath, `event-log:${sessionId}`, fn, this.lockOptions);
  }

  async append(event: AgentEvent): Promise<StoredEnvelope> {
    const prev = this.writeChains.get(event.sessionId) ?? Promise.resolve();
    const task = prev.then(() =>
      this.withSessionFileLock(event.sessionId, async () => {
        // Always verify disk integrity and recover latest seq under the cross-process lock
        // so multiple instances / processes writing the same session NEVER collide on seq.
        const lastSeq = await this.recoverSession(event.sessionId);
        const nextSeq = lastSeq + 1;
        this.seqMap.set(event.sessionId, nextSeq);
        const envelope: StoredEnvelope = { seq: nextSeq, event };
        await appendFile(this.fileFor(event.sessionId), JSON.stringify(envelope) + "\n", "utf8");
        return envelope;
      })
    );
    this.writeChains.set(
      event.sessionId,
      task.catch(() => undefined)
    );
    return task;
  }

  async readAll(sessionId: string): Promise<StoredEnvelope[]> {
    const found = await this.readVerifiedRaw(sessionId);
    if (!found) return [];
    return this.parseRawLog(sessionId, found.raw).envelopes;
  }
}
