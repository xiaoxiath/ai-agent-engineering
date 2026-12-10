/**
 * Append-Only JSONL Event Store for Event Sourcing & Replay (Ch08).
 *
 * Separates the Control Plane's durable state from volatile in-memory process state.
 * Every AgentEvent is persisted sequentially so any session can be audited,
 * replayed, or resumed after a crash without re-burning LLM tokens.
 */

import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { AgentEvent } from "../core/events.js";

export interface StoredEnvelope {
  readonly seq: number;
  readonly event: AgentEvent;
}

export class JsonlEventStore {
  private readonly baseDir: string;
  private readonly seqMap = new Map<string, number>();

  constructor(baseDir: string) {
    this.baseDir = path.resolve(baseDir);
  }

  private fileFor(sessionId: string): string {
    const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
    return path.join(this.baseDir, `${safe}.events.jsonl`);
  }

  async append(event: AgentEvent): Promise<StoredEnvelope> {
    await mkdir(this.baseDir, { recursive: true });
    const nextSeq = (this.seqMap.get(event.sessionId) ?? 0) + 1;
    this.seqMap.set(event.sessionId, nextSeq);
    const envelope: StoredEnvelope = { seq: nextSeq, event };
    await appendFile(this.fileFor(event.sessionId), JSON.stringify(envelope) + "\n", "utf8");
    return envelope;
  }

  async readAll(sessionId: string): Promise<StoredEnvelope[]> {
    try {
      const raw = await readFile(this.fileFor(sessionId), "utf8");
      return raw
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as StoredEnvelope);
    } catch {
      return [];
    }
  }
}
