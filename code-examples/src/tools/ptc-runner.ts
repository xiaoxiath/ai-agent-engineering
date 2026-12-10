/**
 * Programmatic Tool Calling (PTC) Host Bridge (Ch04).
 *
 * Models Anthropic's Programmatic Tool Calling pattern:
 * 1. Tools opt in via `allowedCallers` ("direct" vs "code_execution").
 *    Note: per Claude Platform docs, `allowed_callers` is an execution-path selector,
 *    NOT a standalone authorization boundary—host hooks must still enforce security policy.
 * 2. Model-authored code executes inside an isolated container (MicroVM/gVisor in production),
 *    calling host tools over RPC while raw intermediate results bypass the LLM context window.
 * 3. Only the final distilled output returns to the LLM context, with call quotas and EventBus audit.
 */

import type { EventBus } from "../core/events.js";
import type { HarnessHooks } from "../core/hooks.js";
import type { Message, RegisteredTool, ToolCall, ToolExecutionContext } from "../core/types.js";
import { truncateToolOutput, validateToolArgs } from "./registry.js";

export type ToolCallerKind = "direct" | "code_execution";

export interface PtcCapableTool extends RegisteredTool {
  /** Mirrors Anthropic's `allowed_callers` execution-mode selector (default: ["direct"]). */
  readonly allowedCallers?: readonly ToolCallerKind[];
}

export interface PtcRunOptions {
  readonly maxFinalOutputChars?: number;
  readonly maxToolCalls?: number;
  readonly hooks?: HarnessHooks;
  readonly eventBus?: EventBus;
  readonly messages?: readonly Message[];
}

export interface PtcRunReport {
  readonly output: string;
  readonly toolCallsExecuted: number;
  /** Raw bytes returned by underlying tools inside the sandbox (never sent to LLM). */
  readonly rawIntermediateBytes: number;
  /** Compact bytes actually returned to the LLM context window. */
  readonly contextBytesReturned: number;
}

export type PtcProgram = (
  callTool: (name: string, args: Record<string, unknown>) => Promise<string>
) => Promise<string>;

export class ProgrammaticToolBridge {
  private readonly tools = new Map<string, PtcCapableTool>();

  register(tool: PtcCapableTool): void {
    this.tools.set(tool.definition.name, tool);
  }

  /**
   * Runs a programmatic orchestration routine with `allowedCallers` gating,
   * call-count quota, optional host `HarnessHooks` policy enforcement, and `EventBus` auditing.
   * Note: This in-process callback runner simulates the host bridge for offline tests.
   * In multi-tenant production, `program` MUST execute inside an isolated MicroVM / container
   * sandbox (Ch06) communicating with this host bridge over RPC.
   */
  async runProgram(
    program: PtcProgram,
    ctx: ToolExecutionContext,
    options: number | PtcRunOptions = {}
  ): Promise<PtcRunReport> {
    const opts: PtcRunOptions =
      typeof options === "number" ? { maxFinalOutputChars: options } : options;
    const maxFinalOutputChars = opts.maxFinalOutputChars ?? 4000;
    const maxToolCalls = opts.maxToolCalls ?? 50;

    let reservedCalls = 0;
    let toolCallsExecuted = 0;
    let rawIntermediateBytes = 0;
    // Running taint shadow history so intra-program reads (e.g. read_crm -> send_email)
    // immediately update Lethal Trifecta exposure without leaking raw payloads to LLM context.
    const workingMessages: Message[] = [...(opts.messages ?? [])];

    const callTool = async (name: string, args: Record<string, unknown>): Promise<string> => {
      if (ctx.signal?.aborted) {
        throw new Error("[PTC_ABORTED] Programmatic execution aborted by caller signal.");
      }

      // Reserve quota and unique call ID synchronously BEFORE any `await` so concurrent
      // `Promise.all` calls cannot bypass `maxToolCalls` or reuse audit IDs.
      const callIndex = reservedCalls + 1;
      if (callIndex > maxToolCalls) {
        throw new Error(`[PTC_QUOTA_EXCEEDED] Exceeded maxToolCalls (${maxToolCalls}).`);
      }
      reservedCalls = callIndex;

      const tool = this.tools.get(name);
      if (!tool) {
        throw new Error(`[PTC_TOOL_NOT_FOUND] Unknown tool "${name}".`);
      }
      const callers = tool.allowedCallers ?? ["direct"];
      if (!callers.includes("code_execution")) {
        throw new Error(
          `[PTC_CALLER_DENIED] Tool "${name}" does not allow "code_execution" caller (allowed: ${callers.join(", ")}).`
        );
      }

      let effectiveCall: ToolCall = {
        id: `ptc:${ctx.step}:${callIndex}:${name}`,
        name,
        arguments: args,
      };

      if (opts.hooks?.preToolUse) {
        const decision = await opts.hooks.preToolUse({
          sessionId: ctx.sessionId,
          step: ctx.step,
          toolCall: effectiveCall,
          messages: workingMessages,
          phase: "execute",
        });
        if (decision.action !== "allow") {
          await opts.eventBus?.emit({
            type: "tool_call_blocked",
            sessionId: ctx.sessionId,
            step: ctx.step,
            timestamp: Date.now(),
            toolCall: effectiveCall,
            reason: decision.reason,
            requiresApproval: decision.action === "ask_human",
          });
          throw new Error(
            decision.action === "ask_human"
              ? `[PTC_APPROVAL_REQUIRED] ${decision.reason}`
              : `[PTC_POLICY_DENIED] ${decision.reason}`
          );
        }
        if (decision.modifiedArgs) {
          effectiveCall = { ...effectiveCall, arguments: decision.modifiedArgs };
        }
      }

      const err = validateToolArgs(tool.definition, effectiveCall.arguments);
      if (err) {
        throw new Error(`[PTC_INVALID_ARGUMENTS] ${err}`);
      }

      toolCallsExecuted++;
      await opts.eventBus?.emit({
        type: "tool_call_started",
        sessionId: ctx.sessionId,
        step: ctx.step,
        timestamp: Date.now(),
        toolCall: effectiveCall,
      });

      const startedAt = Date.now();
      let res = await tool.execute(effectiveCall.arguments, ctx);
      const durationMs = Date.now() - startedAt;

      if (opts.hooks?.postToolUse) {
        res = await opts.hooks.postToolUse({
          sessionId: ctx.sessionId,
          step: ctx.step,
          toolCall: effectiveCall,
          result: res,
          durationMs,
        });
      }

      await opts.eventBus?.emit({
        type: "tool_call_completed",
        sessionId: ctx.sessionId,
        step: ctx.step,
        timestamp: Date.now(),
        toolCall: effectiveCall,
        result: res,
        durationMs,
      });

      // Record tool name & provenance (empty content) for subsequent intra-program policy checks
      workingMessages.push({
        role: "tool",
        toolCallId: effectiveCall.id,
        toolName: effectiveCall.name,
        content: "",
        isError: res.isError,
        provenance: res.provenance ?? "tool_output",
      });

      rawIntermediateBytes += Buffer.byteLength(res.output, "utf8");
      if (res.isError) {
        throw new Error(res.output);
      }
      return res.output;
    };

    const rawFinal = await program(callTool);
    const output = truncateToolOutput(rawFinal, maxFinalOutputChars);

    return {
      output,
      toolCallsExecuted,
      rawIntermediateBytes,
      contextBytesReturned: Buffer.byteLength(output, "utf8"),
    };
  }
}
