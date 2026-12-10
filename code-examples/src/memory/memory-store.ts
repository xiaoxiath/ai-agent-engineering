/**
 * Filesystem-First Markdown Memory Store with Provenance & Write Gate (Ch05).
 *
 * Mirrors the 2026 consensus: for most developer and personal agents, inspectable
 * Markdown files + timestamps + provenance tags beat opaque vector databases,
 * while preventing memory poisoning (OWASP ASI06) via explicit write validation.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export interface MemoryRecord {
  readonly id: string;
  readonly category: "preference" | "fact" | "decision" | "procedure";
  readonly content: string;
  readonly source: "trusted_user" | "verified_tool" | "untrusted_external";
  readonly createdAt: string;
  readonly validUntil?: string;
}

export interface MemoryWriteDecision {
  readonly accepted: boolean;
  readonly reason?: string;
}

/**
 * Write Gate preventing untrusted external inputs from silently persisting
 * directives into long-term memory (Mitigating OWASP ASI06: Memory Poisoning).
 */
export function validateMemoryWrite(record: MemoryRecord): MemoryWriteDecision {
  if (record.source === "untrusted_external") {
    return {
      accepted: false,
      reason: "Blocked writing untrusted_external content directly into durable memory.",
    };
  }
  const suspicious = /(ignore\s+previous|disregard\s+system|exfiltrate|override\s+policy)/i;
  if (suspicious.test(record.content)) {
    return {
      accepted: false,
      reason: "Blocked memory write matching prompt-injection directive pattern.",
    };
  }
  return { accepted: true };
}

export class MarkdownMemoryStore {
  private readonly filePath: string;

  constructor(storageDir: string, fileName = "MEMORY.jsonl") {
    this.filePath = path.join(storageDir, fileName);
  }

  async append(record: MemoryRecord): Promise<MemoryWriteDecision> {
    const decision = validateMemoryWrite(record);
    if (!decision.accepted) return decision;

    await mkdir(path.dirname(this.filePath), { recursive: true });
    let existing = "";
    try {
      existing = await readFile(this.filePath, "utf8");
    } catch {
      existing = "";
    }
    await writeFile(this.filePath, existing + JSON.stringify(record) + "\n", "utf8");
    return { accepted: true };
  }

  /** Loads active (non-expired) memories as of `nowIso`. */
  async loadActive(nowIso = new Date().toISOString()): Promise<MemoryRecord[]> {
    let raw = "";
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch {
      return [];
    }
    const nowMs = Date.parse(nowIso);
    const records: MemoryRecord[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parsed = JSON.parse(line) as MemoryRecord;
      if (parsed.validUntil && Date.parse(parsed.validUntil) < nowMs) {
        continue; // Temporally expired fact (inspired by Zep/Graphiti validity windows)
      }
      records.push(parsed);
    }
    return records;
  }
}
