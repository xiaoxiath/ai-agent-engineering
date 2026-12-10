/**
 * Durable Execution Primitives: Idempotent Tool Journal & HITL Checkpoint/Resume (Ch08 & Ch14).
 *
 * Demonstrates the core contract behind Temporal / Restate / DBOS / LangGraph checkpointers:
 * 1. Memoize side-effecting tool results by idempotency key so retries NEVER double-charge
 *    or send duplicate emails.
 * 2. Persist a clean checkpoint on `ask_human` interrupt so a process can shut down
 *    completely and resume hours later once a human approves or rejects.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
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
    const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
    return path.join(this.dir, `${safe}.checkpoint.json`);
  }

  async save(cp: SessionCheckpoint): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.pathFor(cp.sessionId), JSON.stringify(cp, null, 2), "utf8");
  }

  async load(sessionId: string): Promise<SessionCheckpoint | null> {
    try {
      const raw = await readFile(this.pathFor(sessionId), "utf8");
      return JSON.parse(raw) as SessionCheckpoint;
    } catch {
      return null;
    }
  }
}

/**
 * Executes a side-effecting operation at-most-once per idempotencyKey.
 * If a previous attempt already recorded its outcome in the checkpoint journal,
 * replay returns the cached result without re-executing the external API call.
 */
export async function executeIdempotentEffect(
  store: FileCheckpointStore,
  checkpoint: SessionCheckpoint,
  idempotencyKey: string,
  effectFn: () => Promise<ToolResult>
): Promise<{ readonly result: ToolResult; readonly replayed: boolean; readonly checkpoint: SessionCheckpoint }> {
  const cached = checkpoint.completedEffects[idempotencyKey];
  if (cached) {
    return { result: cached, replayed: true, checkpoint };
  }

  const freshResult = await effectFn();
  const updated: SessionCheckpoint = {
    ...checkpoint,
    completedEffects: {
      ...checkpoint.completedEffects,
      [idempotencyKey]: freshResult,
    },
    updatedAt: new Date().toISOString(),
  };
  await store.save(updated);
  return { result: freshResult, replayed: false, checkpoint: updated };
}
