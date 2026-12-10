/**
 * AG-UI Protocol Event Stream Adapter (Ch12).
 *
 * Bridges internal Agent Harness events (`AgentEvent`) to standardized AG-UI
 * Server-Sent Events (SSE) payloads consumed by web/mobile/desktop frontends
 * for live step progress, tool status cards, and approval prompts.
 */

import type { AgentEvent } from "../core/events.js";

export type AgUiEvent =
  | { readonly type: "RUN_STARTED"; readonly threadId: string; readonly timestamp: number }
  | { readonly type: "STEP_STARTED"; readonly stepName: string; readonly timestamp: number }
  | {
      readonly type: "TOOL_CALL_START";
      readonly toolCallId: string;
      readonly toolCallName: string;
      readonly timestamp: number;
    }
  | {
      readonly type: "TOOL_CALL_RESULT";
      readonly toolCallId: string;
      readonly content: string;
      readonly isError: boolean;
      readonly timestamp: number;
    }
  | {
      readonly type: "STATE_DELTA";
      readonly delta: readonly { readonly op: "replace" | "add"; readonly path: string; readonly value: unknown }[];
      readonly timestamp: number;
    }
  | { readonly type: "RUN_FINISHED"; readonly threadId: string; readonly stopReason: string; readonly timestamp: number };

export function translateToAgUiEvent(event: AgentEvent): AgUiEvent | null {
  switch (event.type) {
    case "run_started":
      return { type: "RUN_STARTED", threadId: event.sessionId, timestamp: event.timestamp };
    case "step_started":
      return { type: "STEP_STARTED", stepName: `step-${event.step}`, timestamp: event.timestamp };
    case "tool_call_started":
      return {
        type: "TOOL_CALL_START",
        toolCallId: event.toolCall.id,
        toolCallName: event.toolCall.name,
        timestamp: event.timestamp,
      };
    case "tool_call_completed":
      return {
        type: "TOOL_CALL_RESULT",
        toolCallId: event.toolCall.id,
        content: event.result.output,
        isError: Boolean(event.result.isError),
        timestamp: event.timestamp,
      };
    case "tool_call_blocked":
      return {
        type: "STATE_DELTA",
        timestamp: event.timestamp,
        delta: [
          {
            op: "replace",
            path: "/pendingApproval",
            value: {
              toolCallId: event.toolCall.id,
              toolName: event.toolCall.name,
              reason: event.reason,
              requiresApproval: event.requiresApproval,
            },
          },
        ],
      };
    case "run_finished":
      return {
        type: "RUN_FINISHED",
        threadId: event.sessionId,
        stopReason: event.stopReason,
        timestamp: event.timestamp,
      };
    default:
      return null;
  }
}

export function encodeSseFrame(ev: AgUiEvent): string {
  return `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
}
