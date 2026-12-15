/**
 * Extension Hook Pipeline (Ch02).
 * Keeps the core Agent Loop thin by delegating cross-cutting policies
 * (security gates, output truncation, telemetry, approval interrupts)
 * to composable lifecycle hooks—mirroring Claude Agent SDK & Pi extensions.
 */

import type { Message, StopReason, ToolCall, ToolResult } from "./types.js";

export type PreToolDecision =
  | { readonly action: "allow"; readonly modifiedArgs?: Record<string, unknown> }
  | { readonly action: "deny"; readonly reason: string }
  | { readonly action: "ask_human"; readonly reason: string };

export interface BeforeModelCallResult {
  readonly abortReason?: string;
  /** Optional explicit stop reason (defaults to "hook_aborted", e.g. "budget_exceeded"). */
  readonly stopReason?: Extract<StopReason, "budget_exceeded" | "hook_aborted">;
  readonly messages?: readonly Message[];
}

export type TurnEndDecision =
  | { readonly action: "end" }
  | {
      readonly action: "continue";
      /** Optional user/system reminder message injected before the continuation turn. */
      readonly injectMessage?: Message;
      readonly reason?: string;
    };

export interface HarnessHooks {
  /** Called before invoking a tool. Can inspect, mutate args, deny, or pause for HITL. */
  preToolUse?(ctx: {
    sessionId: string;
    step: number;
    toolCall: ToolCall;
    messages: readonly Message[];
    /**
     * `"precheck"` runs across a multi-call batch before any side effect (hooks MUST NOT
     * consume single-use approval grants during precheck); `"execute"` (default) runs
     * right at the execution boundary against live updated messages.
     */
    phase?: "precheck" | "execute";
  }): Promise<PreToolDecision> | PreToolDecision;

  /** Called after a tool executes. Can sanitize, truncate, or annotate the result. */
  postToolUse?(ctx: {
    sessionId: string;
    step: number;
    toolCall: ToolCall;
    result: ToolResult;
    durationMs: number;
  }): Promise<ToolResult> | ToolResult;

  /** Called right before each model request. Can trigger compaction or check budgets. */
  beforeModelCall?(ctx: {
    sessionId: string;
    step: number;
    messages: readonly Message[];
  }): Promise<BeforeModelCallResult> | BeforeModelCallResult;

  /**
   * Called when the assistant produces a terminal non-tool response (`finishReason="stop"`).
   * Enables Stop-Hook / self-verification loops; `stopHookActive` signals that the previous
   * turn already continued via `onTurnEnd` so hooks can bound retries and prevent infinite loops.
   */
  onTurnEnd?(ctx: {
    sessionId: string;
    step: number;
    assistantMessage: Message;
    messages: readonly Message[];
    stopHookActive: boolean;
  }): Promise<TurnEndDecision> | TurnEndDecision;
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return value !== null && (typeof value === "object" || typeof value === "function") && "then" in value && typeof (value as { then?: unknown }).then === "function";
}

/** Composes multiple hook implementations in registration order (stays synchronous when all hooks are sync). */
export function composeHooks(...hookList: readonly HarnessHooks[]): HarnessHooks {
  return {
    preToolUse(ctx): Promise<PreToolDecision> | PreToolDecision {
      let currentArgs = ctx.toolCall.arguments;

      const continueAsync = async (
        startIndex: number,
        pendingDecision: Promise<PreToolDecision>
      ): Promise<PreToolDecision> => {
        const firstDecision = await pendingDecision;
        if (firstDecision.action !== "allow") return firstDecision;
        if (firstDecision.modifiedArgs) currentArgs = firstDecision.modifiedArgs;
        for (let i = startIndex + 1; i < hookList.length; i += 1) {
          const h = hookList[i]!;
          if (!h.preToolUse) continue;
          const decision = await h.preToolUse({
            ...ctx,
            toolCall: { ...ctx.toolCall, arguments: currentArgs },
          });
          if (decision.action !== "allow") return decision;
          if (decision.modifiedArgs) currentArgs = decision.modifiedArgs;
        }
        return { action: "allow", modifiedArgs: currentArgs };
      };

      for (let i = 0; i < hookList.length; i += 1) {
        const h = hookList[i]!;
        if (!h.preToolUse) continue;
        const result = h.preToolUse({
          ...ctx,
          toolCall: { ...ctx.toolCall, arguments: currentArgs },
        });
        if (isPromiseLike(result)) {
          return continueAsync(i, result);
        }
        if (result.action !== "allow") {
          return result;
        }
        if (result.modifiedArgs) {
          currentArgs = result.modifiedArgs;
        }
      }
      return { action: "allow", modifiedArgs: currentArgs };
    },

    async postToolUse(ctx) {
      let currentResult = ctx.result;
      for (const h of hookList) {
        if (!h.postToolUse) continue;
        currentResult = await h.postToolUse({ ...ctx, result: currentResult });
      }
      return currentResult;
    },

    async beforeModelCall(ctx) {
      let currentMessages = ctx.messages;
      for (const h of hookList) {
        if (!h.beforeModelCall) continue;
        const out = await h.beforeModelCall({ ...ctx, messages: currentMessages });
        if (out.abortReason) return out;
        if (out.messages) currentMessages = out.messages;
      }
      return { messages: currentMessages };
    },

    async onTurnEnd(ctx) {
      for (const h of hookList) {
        if (!h.onTurnEnd) continue;
        const decision = await h.onTurnEnd(ctx);
        if (decision.action === "continue") return decision;
      }
      return { action: "end" };
    },
  };
}
