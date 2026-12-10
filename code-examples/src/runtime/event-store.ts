/**
 * Append-Only JSONL Event Store for Event Auditing & Crash-Safe Replay (Ch08).
 *
 * Guarantees:
 * - Lossless lowercase hex filenames (immune to case-insensitive macOS/Windows collisions),
 *   with verified `sessionId`-checked fallback migration for legacy `base64url` logs
 * - Lazy sequence recovery from existing disk log across process restarts
 * - Trims ONLY an unterminated torn trailing line (`!raw.endsWith("\n")`) atomically before
 *   new appends; throws loudly on any complete newline-terminated corrupt record
 * - Per-session serialized writes (no interleaved sequence numbers)
 */

import { randomUUID } from "node:crypto";
import { appendFile, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type { AgentEvent } from "../core/events.js";

export interface StoredEnvelope {
  readonly seq: number;
  readonly event: AgentEvent;
}

export class JsonlEventStore {
  private readonly baseDir: string;
  private readonly seqMap = new Map<string, number>();
  private readonly writeChains = new Map<string, Promise<unknown>>();

  constructor(baseDir: string) {
    this.baseDir = path.resolve(baseDir);
  }

  private fileFor(sessionId: string): string {
    const encoded = Buffer.from(sessionId, "utf8").toString("hex");
    return path.join(this.baseDir, `${encoded}.events.jsonl`);
  }

  private legacyFileFor(sessionId: string): string {
    const encoded = Buffer.from(sessionId, "utf8").toString("base64url");
    return path.join(this.baseDir, `${encoded}.events.jsonl`);
  }

  private parseRawLog(
    sessionId: string,
    raw: string
  ): { readonly envelopes: StoredEnvelope[]; readonly validLines: string[]; readonly hadTornTail: boolean } {
    const hasTrailingNewline = raw.endsWith("\n");
    const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const envelopes: StoredEnvelope[] = [];
    const validLines: string[] = [];
    let hadTornTail = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      try {
        const parsed = JSON.parse(line) as StoredEnvelope;
        envelopes.push(parsed);
        validLines.push(line);
      } catch (parseErr) {
        // Tolerate ONLY an unterminated partial last line from an abrupt crash.
        // A newline-terminated invalid record is corruption and MUST fail loudly.
        if (i === lines.length - 1 && !hasTrailingNewline) {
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
    // accept ONLY if records inside belong to exact `sessionId` (blocks case-insensitive cross-reads).
    try {
      const legacyRaw = await readFile(this.legacyFileFor(sessionId), "utf8");
      const parsed = this.parseRawLog(sessionId, legacyRaw);
      if (parsed.envelopes.length > 0 && parsed.envelopes[0]!.event.sessionId === sessionId) {
        return { raw: legacyRaw, fromLegacy: true };
      }
      return null;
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

  async append(event: AgentEvent): Promise<StoredEnvelope> {
    const prev = this.writeChains.get(event.sessionId) ?? Promise.resolve();
    const task = prev.then(async () => {
      await mkdir(this.baseDir, { recursive: true });
      if (!this.seqMap.has(event.sessionId)) {
        const lastSeq = await this.recoverSession(event.sessionId);
        this.seqMap.set(event.sessionId, lastSeq);
      }
      const nextSeq = (this.seqMap.get(event.sessionId) ?? 0) + 1;
      this.seqMap.set(event.sessionId, nextSeq);
      const envelope: StoredEnvelope = { seq: nextSeq, event };
      await appendFile(this.fileFor(event.sessionId), JSON.stringify(envelope) + "\n", "utf8");
      return envelope;
    });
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
