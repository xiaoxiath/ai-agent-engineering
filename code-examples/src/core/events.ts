/**
 * Structured event stream emitted by the Agent Harness (Ch02, Ch08, Ch13).
 * Downstream observers (CLI renderers, EventStore, OTel tracers, AG-UI encoders)
 * subscribe to this append-only stream without coupling to the loop internals.
 */

import type { StopReason, TokenUsage, ToolCall, ToolResult } from "./types.js";

export type AgentEvent =
  | {
      readonly type: "run_started";
      readonly sessionId: string;
      readonly timestamp: number;
      readonly model: string;
      readonly isRoot?: boolean;
    }
  | {
      readonly type: "step_started";
      readonly sessionId: string;
      readonly step: number;
      readonly timestamp: number;
    }
  | {
      readonly type: "model_call_started";
      readonly sessionId: string;
      readonly step: number;
      readonly timestamp: number;
      readonly model: string;
      readonly channel?: string;
    }
  | {
      readonly type: "model_call_failed";
      readonly sessionId: string;
      readonly step: number;
      readonly timestamp: number;
      readonly model: string;
      readonly channel?: string;
      readonly durationMs: number;
      readonly statusCode?: number;
      readonly errorCode: string;
      readonly message: string;
    }
  | {
      readonly type: "model_responded";
      readonly sessionId: string;
      readonly step: number;
      readonly timestamp: number;
      readonly model: string;
      readonly channel?: string;
      readonly durationMs?: number;
      readonly finishReason: string;
      readonly usage: TokenUsage;
      readonly contentPreview: string;
      readonly toolCallCount: number;
    }
  | {
      readonly type: "tool_call_requested";
      readonly sessionId: string;
      readonly step: number;
      readonly timestamp: number;
      readonly toolCall: ToolCall;
    }
  | {
      readonly type: "tool_call_started";
      readonly sessionId: string;
      readonly step: number;
      readonly timestamp: number;
      readonly toolCall: ToolCall;
    }
  | {
      readonly type: "tool_call_blocked";
      readonly sessionId: string;
      readonly step: number;
      readonly timestamp: number;
      readonly toolCall: ToolCall;
      readonly reason: string;
      readonly requiresApproval: boolean;
    }
  | {
      readonly type: "tool_call_completed";
      readonly sessionId: string;
      readonly step: number;
      readonly timestamp: number;
      readonly toolCall: ToolCall;
      readonly result: ToolResult;
      readonly durationMs: number;
    }
  | {
      readonly type: "context_compacted";
      readonly sessionId: string;
      readonly step: number;
      readonly timestamp: number;
      readonly beforeTokens: number;
      readonly afterTokens: number;
      readonly strategy: string;
    }
  | {
      readonly type: "run_finished";
      readonly sessionId: string;
      readonly timestamp: number;
      readonly stopReason: StopReason;
      readonly steps: number;
    };

export type EventListener = (event: AgentEvent) => void | Promise<void>;

export class EventBus {
  private readonly listeners: EventListener[] = [];

  subscribe(listener: EventListener): () => void {
    this.listeners.push(listener);
    return () => {
      const idx = this.listeners.indexOf(listener);
      if (idx >= 0) this.listeners.splice(idx, 1);
    };
  }

  async emit(event: AgentEvent): Promise<void> {
    // Pass isolated clones so listeners cannot mutate live harness state.
    const snapshot = structuredClone(event);
    for (const listener of [...this.listeners]) {
      await listener(snapshot);
    }
  }
}
