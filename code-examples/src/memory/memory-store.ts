/**
 * Filesystem-First Inspectable Memory Store with Taint-Aware Write Gate (Ch05).
 *
 * Uses atomic OS `appendFile` (safe against concurrent in-process writes),
 * fail-closed JSON/timestamp validation, and session-taint-aware write gating
 * to mitigate OWASP ASI06 (Memory and Context Poisoning).
 */

import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";

export interface MemoryRecord {
  readonly id: string;
  readonly category: "preference" | "fact" | "decision" | "procedure";
  readonly content: string;
  readonly source: "trusted_user" | "tool_output" | "untrusted_external";
  readonly createdAt: string;
  readonly validUntil?: string;
}

export interface MemoryWriteContext {
  /** Derived from authenticated host session state: true if session ingested untrusted content. */
  readonly sessionHasUntrustedInput?: boolean;
}

export interface MemoryWriteDecision {
  readonly accepted: boolean;
  readonly reason?: string;
}

/**
 * Write Gate preventing untrusted external inputs—or writes proposed inside a
 * session already tainted by untrusted content—from persisting into durable memory.
 */
export function validateMemoryWrite(
  record: MemoryRecord,
  writeCtx: MemoryWriteContext = {}
): MemoryWriteDecision {
  if (record.source === "untrusted_external" || writeCtx.sessionHasUntrustedInput) {
    return {
      accepted: false,
      reason: "Blocked writing untrusted or tainted-session content into durable memory.",
    };
  }
  if (record.validUntil !== undefined && Number.isNaN(Date.parse(record.validUntil))) {
    return {
      accepted: false,
      reason: `Blocked memory write with unparseable validUntil timestamp "${record.validUntil}".`,
    };
  }
  // Low-coverage heuristic secondary filter (structural provenance gate above is primary).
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

  async append(
    record: MemoryRecord,
    writeCtx: MemoryWriteContext = {}
  ): Promise<MemoryWriteDecision> {
    const decision = validateMemoryWrite(record, writeCtx);
    if (!decision.accepted) return decision;

    await mkdir(path.dirname(this.filePath), { recursive: true });
    // Atomic append avoids read-modify-write lost updates under concurrent callers.
    await appendFile(this.filePath, JSON.stringify(record) + "\n", "utf8");
    return { accepted: true };
  }

  /** Loads active (non-expired) memories as of `nowIso`. Only ENOENT returns empty. */
  async loadActive(nowIso = new Date().toISOString()): Promise<MemoryRecord[]> {
    let raw = "";
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }

    const nowMs = Date.parse(nowIso);
    const records: MemoryRecord[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parsed = JSON.parse(line) as MemoryRecord;
      if (parsed.validUntil !== undefined) {
        const expMs = Date.parse(parsed.validUntil);
        if (Number.isNaN(expMs) || expMs < nowMs) {
          continue; // Fail-closed on invalid or temporally expired validity windows
        }
      }
      records.push(parsed);
    }
    return records;
  }

  /** Renders active memories as human-auditable Markdown for PR/diff review. */
  async exportMarkdown(nowIso = new Date().toISOString()): Promise<string> {
    const active = await this.loadActive(nowIso);
    if (active.length === 0) return "# Active Memory\n\n_(empty)_\n";
    const lines = active.map(
      (r) =>
        `- [${r.category} | ${r.source} | ${r.createdAt.slice(0, 10)}] ${r.content}${
          r.validUntil ? ` (validUntil: ${r.validUntil.slice(0, 10)})` : ""
        }`
    );
    return `# Active Memory\n\n${lines.join("\n")}\n`;
  }
}
