/**
 * Append-Only JSONL Event Store for Event Auditing & Crash-Safe Replay (Ch08).
 *
 * Guarantees:
 * - Lossless lowercase hex filenames (immune to case-insensitive macOS/Windows collisions)
 * - Lazy sequence recovery from existing disk log across process restarts
 * - Truncates an incomplete torn trailing line atomically before appending after crash recovery
 * - Per-session serialized writes (no interleaved sequence numbers)
 * - Fail-closed reads: only ENOENT returns empty; tolerates at most a partial
 *   torn trailing line from an abrupt crash while surfacing mid-file corruption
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

  /** Recovers last valid seq and atomically trims any torn trailing line before new appends. */
  private async recoverSession(sessionId: string): Promise<number> {
    const target = this.fileFor(sessionId);
    let raw: string;
    try {
      raw = await readFile(target, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw err;
    }

    const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const validLines: string[] = [];
    let lastSeq = 0;
    let hadTornTail = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      try {
        const parsed = JSON.parse(line) as StoredEnvelope;
        validLines.push(line);
        lastSeq = parsed.seq;
      } catch (parseErr) {
        if (i === lines.length - 1) {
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

    const missingFinalNewline = raw.length > 0 && !raw.endsWith("\n");
    if (hadTornTail || missingFinalNewline) {
      const cleaned = validLines.length > 0 ? validLines.join("\n") + "\n" : "";
      const tmp = `${target}.${randomUUID()}.tmp`;
      const handle = await open(tmp, "w");
      try {
        await handle.writeFile(cleaned, "utf8");
        await handle.sync();
      } catch (err) {
        await handle.close();
        await unlink(tmp).catch(() => undefined);
        throw err;
      }
      await handle.close();
      await rename(tmp, target);
    }

    return lastSeq;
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
    let raw: string;
    try {
      raw = await readFile(this.fileFor(sessionId), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }

    const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const out: StoredEnvelope[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      try {
        out.push(JSON.parse(line) as StoredEnvelope);
      } catch (parseErr) {
        // Tolerate only an incomplete torn trailing line from an abrupt crash; fail on mid-log corruption.
        if (i === lines.length - 1) break;
        throw new Error(
          `Corrupt event log for session "${sessionId}" at line ${i + 1}: ${
            parseErr instanceof Error ? parseErr.message : String(parseErr)
          }`
        );
      }
    }
    return out;
  }
}
