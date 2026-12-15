/**
 * AG-UI Protocol Event Stream Adapter (Ch13).
 *
 * Bridges internal Agent Harness events (`AgentEvent`) to AG-UI 1.0 aligned
 * Server-Sent Events (SSE) frames:
 * - Emits required `runId` on RUN_STARTED / RUN_FINISHED and `messageId` on TOOL_CALL_RESULT
 * - Establishes baseline `STATE_SNAPSHOT` on run start so JSON Patch `STATE_DELTA` updates apply cleanly
 * - Separates `requiresApproval: true` (`/pendingApproval` with structured raw `arguments`)
 *   from hard policy denials (`/blockedToolCalls`) so denied calls NEVER render as approval cards
 * - Emits AG-UI 1.0 `RunFinishedOutcome` (`outcome: { type: "interrupt", interrupts: [...] }` on
 *   `interrupted_for_approval`, `{ type: "cancelled" }` on `aborted`, `{ type: "success" }` otherwise)
 */

import type { AgentEvent } from "../core/events.js";

export interface AgUiInterrupt {
  readonly id: string;
  readonly reason: string;
  readonly message: string;
  readonly toolCallId?: string;
}

export type AgUiRunFinishedOutcome =
  | { readonly type: "success" }
  | { readonly type: "interrupt"; readonly interrupts: readonly AgUiInterrupt[] }
  | { readonly type: "cancelled" };

export type AgUiEvent =
  | {
      readonly type: "RUN_STARTED";
      readonly threadId: string;
      readonly runId: string;
      readonly timestamp: number;
    }
  | {
      readonly type: "STATE_SNAPSHOT";
      readonly snapshot: Record<string, unknown>;
      readonly timestamp: number;
    }
  | { readonly type: "STEP_STARTED"; readonly stepName: string; readonly timestamp: number }
  | {
      readonly type: "TOOL_CALL_START";
      readonly toolCallId: string;
      readonly toolCallName: string;
      readonly timestamp: number;
    }
  | {
      readonly type: "TOOL_CALL_END";
      readonly toolCallId: string;
      readonly timestamp: number;
    }
  | {
      readonly type: "TOOL_CALL_RESULT";
      readonly messageId: string;
      readonly toolCallId: string;
      readonly content: string;
      readonly role: "tool";
      readonly timestamp: number;
    }
  | {
      readonly type: "STATE_DELTA";
      readonly delta: readonly {
        readonly op: "replace" | "add" | "remove";
        readonly path: string;
        readonly value?: unknown;
      }[];
      readonly timestamp: number;
    }
  | {
      readonly type: "RUN_FINISHED";
      readonly threadId: string;
      readonly runId: string;
      readonly outcome: AgUiRunFinishedOutcome;
      readonly result?: Record<string, unknown>;
      readonly timestamp: number;
    }
  | {
      readonly type: "RUN_ERROR";
      readonly message: string;
      readonly code: string;
      readonly timestamp: number;
    };

export function translateToAgUiEvents(
  event: AgentEvent,
  runId = `run-${event.sessionId}`,
  pendingInterrupt?: AgUiInterrupt
): AgUiEvent[] {
  switch (event.type) {
    case "run_started":
      return [
        { type: "RUN_STARTED", threadId: event.sessionId, runId, timestamp: event.timestamp },
        {
          type: "STATE_SNAPSHOT",
          timestamp: event.timestamp,
          snapshot: { pendingApproval: null, blockedToolCalls: [] },
        },
      ];
    case "step_started":
      return [{ type: "STEP_STARTED", stepName: `step-${event.step}`, timestamp: event.timestamp }];
    case "tool_call_started":
      return [
        {
          type: "TOOL_CALL_START",
          toolCallId: event.toolCall.id,
          toolCallName: event.toolCall.name,
          timestamp: event.timestamp,
        },
      ];
    case "tool_call_completed":
      return [
        { type: "TOOL_CALL_END", toolCallId: event.toolCall.id, timestamp: event.timestamp },
        {
          type: "TOOL_CALL_RESULT",
          messageId: `msg-${event.toolCall.id}`,
          toolCallId: event.toolCall.id,
          content: event.result.output,
          role: "tool",
          timestamp: event.timestamp,
        },
      ];
    case "tool_call_blocked":
      if (event.requiresApproval) {
        return [
          {
            type: "STATE_DELTA",
            timestamp: event.timestamp,
            delta: [
              {
                op: "replace",
                path: "/pendingApproval",
                value: {
                  toolCallId: event.toolCall.id,
                  toolName: event.toolCall.name,
                  arguments: event.toolCall.arguments,
                  reason: event.reason,
                },
              },
            ],
          },
        ];
      }
      // Hard denials MUST NOT populate /pendingApproval; append to /blockedToolCalls instead.
      return [
        {
          type: "STATE_DELTA",
          timestamp: event.timestamp,
          delta: [
            {
              op: "add",
              path: "/blockedToolCalls/-",
              value: {
                toolCallId: event.toolCall.id,
                toolName: event.toolCall.name,
                reason: event.reason,
              },
            },
          ],
        },
      ];
    case "run_finished": {
      if (event.stopReason === "interrupted_for_approval") {
        const interrupt: AgUiInterrupt = pendingInterrupt ?? {
          id: `interrupt-${runId}`,
          reason: "human_approval_required",
          message: "Human approval is required before resuming this run.",
        };
        return [
          {
            type: "RUN_FINISHED",
            threadId: event.sessionId,
            runId,
            outcome: { type: "interrupt", interrupts: [interrupt] },
            timestamp: event.timestamp,
          },
        ];
      }
      if (event.stopReason === "aborted") {
        return [
          {
            type: "RUN_FINISHED",
            threadId: event.sessionId,
            runId,
            outcome: { type: "cancelled" },
            timestamp: event.timestamp,
          },
        ];
      }
      if (event.stopReason === "completed") {
        return [
          {
            type: "RUN_FINISHED",
            threadId: event.sessionId,
            runId,
            outcome: { type: "success" },
            result: { stopReason: event.stopReason, steps: event.steps },
            timestamp: event.timestamp,
          },
        ];
      }
      return [
        {
          type: "RUN_ERROR",
          message: `Run terminated with stopReason="${event.stopReason}" after ${event.steps} steps.`,
          code: event.stopReason,
          timestamp: event.timestamp,
        },
      ];
    }
    default:
      return [];
  }
}

/**
 * Stateful per-run AG-UI translator that remembers approval-blocking tool calls
 * so `RUN_FINISHED` emits a conformant AG-UI 1.0 `interrupt` outcome carrying `toolCallId`.
 */
export function createAgUiTranslator(runId: string): (event: AgentEvent) => AgUiEvent[] {
  let lastApprovalInterrupt: AgUiInterrupt | undefined;
  return (event: AgentEvent): AgUiEvent[] => {
    if (event.type === "tool_call_blocked" && event.requiresApproval) {
      lastApprovalInterrupt = {
        id: `interrupt-${runId}-${event.toolCall.id}`,
        reason: "human_approval_required",
        message: event.reason,
        toolCallId: event.toolCall.id,
      };
    }
    return translateToAgUiEvents(event, runId, lastApprovalInterrupt);
  };
}

export interface AgUiCursorFrame {
  readonly cursor: string;
  readonly seq: number;
  readonly frameIndex: number;
  readonly event: AgUiEvent;
}

export function encodeSseFrame(ev: AgUiEvent, cursorId?: string): string {
  const idLine = cursorId ? `id: ${cursorId}\n` : "";
  return `${idLine}event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
}

/**
 * Bounded frame-level replay buffer for AG-UI SSE reconnection (Ch12/Ch13).
 * Because a single internal AgentEvent (`seq`) can emit multiple AG-UI frames
 * (e.g. `TOOL_CALL_END` + `TOOL_CALL_RESULT`), cursors use `${seq}:${frameIndex}`
 * so a client disconnecting between sibling frames replays with zero frame loss.
 */
export class AgUiReplayBuffer {
  private readonly frames: AgUiCursorFrame[] = [];
  private readonly maxFrames: number;
  private evictedCount = 0;

  constructor(maxFrames = 512) {
    if (!Number.isInteger(maxFrames) || maxFrames <= 0) {
      throw new RangeError(`AgUiReplayBuffer maxFrames must be a positive integer (got ${maxFrames})`);
    }
    this.maxFrames = maxFrames;
  }

  push(seq: number, events: readonly AgUiEvent[]): readonly AgUiCursorFrame[] {
    const added: AgUiCursorFrame[] = [];
    for (let i = 0; i < events.length; i++) {
      const frame: AgUiCursorFrame = {
        cursor: `${seq}:${i}`,
        seq,
        frameIndex: i,
        event: events[i]!,
      };
      this.frames.push(frame);
      added.push(frame);
    }
    if (this.frames.length > this.maxFrames) {
      const overflow = this.frames.length - this.maxFrames;
      this.frames.splice(0, overflow);
      this.evictedCount += overflow;
    }
    return added;
  }

  replayAfter(lastEventId?: string): {
    readonly frames: readonly AgUiCursorFrame[];
    readonly requiresSnapshot: boolean;
  } {
    if (!lastEventId) {
      if (this.evictedCount > 0) {
        // Never feed orphan STATE_DELTA patches to a fresh client once the initial baseline
        // STATE_SNAPSHOT has been evicted from the bounded ring buffer.
        const firstSnapshotIdx = this.frames.findIndex((f) => f.event.type === "STATE_SNAPSHOT");
        if (firstSnapshotIdx === -1) {
          return { frames: [], requiresSnapshot: true };
        }
        return { frames: this.frames.slice(firstSnapshotIdx), requiresSnapshot: false };
      }
      return { frames: [...this.frames], requiresSnapshot: false };
    }
    const idx = this.frames.findIndex((f) => f.cursor === lastEventId);
    if (idx === -1) {
      return { frames: [], requiresSnapshot: true };
    }
    return { frames: this.frames.slice(idx + 1), requiresSnapshot: false };
  }
}
