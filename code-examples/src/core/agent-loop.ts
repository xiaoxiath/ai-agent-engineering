/**
 * Minimal Agent Harness Core Loop (Ch01–Ch02).
 *
 * Design principles:
 * 1. Keep the execution loop small, explicit, and inspectable.
 * 2. Guard against runaway loops via maxSteps, doom-loop signature detection,
 *    and AbortSignal checks across every async boundary.
 * 3. Enforce default Poka-Yoke argument validation and bounded output truncation.
 * 4. Pre-authorize every tool call in a batch before executing side effects so
 *    `interrupted_for_approval` leaves zero partial side effects for that batch.
 */

import { createHash, randomUUID } from "node:crypto";
import { truncateToolOutput, validateToolArgs } from "../tools/registry.js";
import { EventBus } from "./events.js";
import type { HarnessHooks, PreToolDecision } from "./hooks.js";
import type { SteeringQueue } from "./steering-queue.js";
import type {
  AgentRunResult,
  Message,
  ModelProvider,
  RegisteredTool,
  StopReason,
  ToolCall,
} from "./types.js";

export interface AgentLoopConfig {
  readonly sessionId?: string;
  readonly model: string;
  readonly systemPrompt: string;
  readonly provider: ModelProvider;
  readonly tools: readonly RegisteredTool[];
  readonly maxSteps?: number;
  /** Abort if the exact same (tool + args) sequence repeats N consecutive times. */
  readonly maxRepeatedToolCalls?: number;
  /** Max characters retained from any direct tool output (default 8000). */
  readonly maxToolOutputChars?: number;
  /** Marks whether this run is a root user session or a nested subagent invocation. */
  readonly isRoot?: boolean;
  readonly workspaceRoot?: string;
  readonly hooks?: HarnessHooks;
  readonly eventBus?: EventBus;
  /** Optional mid-run steering & follow-up dual queue (Ch02 §2.6). */
  readonly steeringQueue?: SteeringQueue;
  readonly signal?: AbortSignal;
}

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function signatureOf(toolCalls: readonly ToolCall[]): string {
  const normalized = toolCalls.map((c) => ({
    name: c.name,
    args: sortKeys(c.arguments),
  }));
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex").slice(0, 16);
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort(compareCodePoint)) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export async function runAgentLoop(
  initialMessages: readonly Message[],
  config: AgentLoopConfig
): Promise<AgentRunResult> {
  const sessionId = config.sessionId ?? randomUUID();
  const maxSteps = config.maxSteps ?? 12;
  const maxRepeated = config.maxRepeatedToolCalls ?? 3;
  const maxOutputChars = config.maxToolOutputChars ?? 8000;
  const bus = config.eventBus ?? new EventBus();

  const toolMap = new Map<string, RegisteredTool>();
  for (const t of config.tools) {
    if (toolMap.has(t.definition.name)) {
      throw new Error(`Duplicate tool registration: "${t.definition.name}"`);
    }
    toolMap.set(t.definition.name, t);
  }
  // Code-point sorted definitions guarantee byte-identical prefix across locales/workers (Ch03).
  const activeDefinitions = [...config.tools]
    .filter((t) => !t.definition.deferred)
    .sort((a, b) => compareCodePoint(a.definition.name, b.definition.name))
    .map((t) => t.definition);
  const activeToolNames = activeDefinitions.map((d) => d.name);

  let messages: Message[] = [...initialMessages];
  const totalUsage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    cacheWrite5mTokens: number;
    cacheWrite1hTokens: number;
    missing?: boolean;
  } = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
  };

  let lastSignature = "";
  let repeatCount = 0;
  let steps = 0;
  let stopHookActive = false;

  const safeEmit = async (event: Parameters<EventBus["emit"]>[0]): Promise<void> => {
    await bus.emit(event);
  };

  const finish = async (
    stopReason: StopReason,
    finalOutput: string,
    errorMessage?: string
  ): Promise<AgentRunResult> => {
    try {
      await safeEmit({
        type: "run_finished",
        sessionId,
        timestamp: Date.now(),
        stopReason,
        steps,
      });
    } catch {
      // Preserve terminal AgentRunResult even if an observer fails during shutdown.
    }
    return {
      sessionId,
      stopReason,
      finalOutput,
      messages,
      steps,
      totalUsage,
      errorMessage,
    };
  };

  try {
    await safeEmit({
      type: "run_started",
      sessionId,
      timestamp: Date.now(),
      model: config.model,
      isRoot: config.isRoot ?? true,
    });

    for (let step = 1; step <= maxSteps; step++) {
      if (config.signal?.aborted) {
        return finish("aborted", "", "Run aborted by caller signal");
      }
      steps = step;

      await safeEmit({
        type: "step_started",
        sessionId,
        step,
        timestamp: Date.now(),
      });

      if (config.hooks?.beforeModelCall) {
        const pre = await config.hooks.beforeModelCall({ sessionId, step, messages });
        if (pre.abortReason) {
          return finish(pre.stopReason ?? "hook_aborted", "", pre.abortReason);
        }
        if (pre.messages) {
          messages = [...pre.messages];
        }
      }

      let response;
      const modelStartedAt = Date.now();
      await safeEmit({
        type: "model_call_started",
        sessionId,
        step,
        timestamp: modelStartedAt,
        model: config.model,
        channel: config.provider.name,
      });
      if (config.signal?.aborted) {
        return finish("aborted", "", "Run aborted before model invocation");
      }
      try {
        response = await config.provider.generate(
          {
            model: config.model,
            systemPrompt: config.systemPrompt,
            messages,
            tools: activeDefinitions,
          },
          config.signal
        );
      } catch (err) {
        const durationMs = Math.max(0, Date.now() - modelStartedAt);
        if (config.signal?.aborted) {
          return finish("aborted", "", "Model invocation aborted by caller signal");
        }
        const msg = err instanceof Error ? err.message : String(err);
        const errObj = err as { status?: number; statusCode?: number; code?: string };
        const httpMatch = /\b(?:HTTP|status|error)\s+(\d{3})\b/i.exec(msg);
        const statusCode =
          typeof errObj?.statusCode === "number"
            ? errObj.statusCode
            : typeof errObj?.status === "number"
              ? errObj.status
              : httpMatch
                ? Number(httpMatch[1])
                : undefined;
        const errorCode =
          typeof errObj?.code === "string"
            ? errObj.code
            : statusCode !== undefined
              ? `http_${statusCode}`
              : "provider_error";
        try {
          await safeEmit({
            type: "model_call_failed",
            sessionId,
            step,
            timestamp: Date.now(),
            model: config.model,
            channel: config.provider.name,
            durationMs,
            statusCode,
            errorCode,
            message: msg,
          });
        } catch {
          // Preserve original provider error if observer fails.
        }
        return finish("error", "", `Model invocation failed: ${msg}`);
      }
      const modelDurationMs = Math.max(0, Date.now() - modelStartedAt);

      // Settle already-received model usage & emit `model_responded` BEFORE checking AbortSignal
      // so a cancellation racing with a completed model response NEVER erases billed spend.
      const isSafeInt = (n: unknown): n is number =>
        typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
      const usageValid =
        !response.usage.missing &&
        isSafeInt(response.usage.inputTokens) &&
        isSafeInt(response.usage.outputTokens) &&
        (response.usage.cacheReadTokens === undefined || isSafeInt(response.usage.cacheReadTokens)) &&
        (response.usage.cacheWriteTokens === undefined || isSafeInt(response.usage.cacheWriteTokens)) &&
        (response.usage.cacheWrite5mTokens === undefined || isSafeInt(response.usage.cacheWrite5mTokens)) &&
        (response.usage.cacheWrite1hTokens === undefined || isSafeInt(response.usage.cacheWrite1hTokens));

      const declaredWrite = isSafeInt(response.usage.cacheWriteTokens) ? response.usage.cacheWriteTokens : 0;
      const opt5m = isSafeInt(response.usage.cacheWrite5mTokens) ? response.usage.cacheWrite5mTokens : undefined;
      const opt1h = isSafeInt(response.usage.cacheWrite1hTokens) ? response.usage.cacheWrite1hTokens : undefined;
      let turnWrite5m: number;
      let turnWrite1h: number;
      let ttlConflict = false;
      if (opt5m !== undefined && opt1h !== undefined) {
        if (response.usage.cacheWriteTokens !== undefined && opt5m + opt1h !== declaredWrite) {
          ttlConflict = true;
        }
        turnWrite5m = opt5m;
        turnWrite1h = opt1h;
      } else if (opt5m !== undefined) {
        if (response.usage.cacheWriteTokens !== undefined && opt5m > declaredWrite) {
          ttlConflict = true;
        }
        turnWrite5m = opt5m;
        turnWrite1h = Math.max(0, declaredWrite - turnWrite5m);
      } else if (opt1h !== undefined) {
        if (response.usage.cacheWriteTokens !== undefined && opt1h > declaredWrite) {
          ttlConflict = true;
        }
        turnWrite1h = opt1h;
        turnWrite5m = Math.max(0, declaredWrite - turnWrite1h);
      } else {
        turnWrite5m = declaredWrite;
        turnWrite1h = 0;
      }

      if (!usageValid || ttlConflict) {
        totalUsage.missing = true;
      } else {
        totalUsage.inputTokens += response.usage.inputTokens;
        totalUsage.outputTokens += response.usage.outputTokens;
        totalUsage.cacheReadTokens += response.usage.cacheReadTokens ?? 0;
        totalUsage.cacheWriteTokens += Math.max(declaredWrite, turnWrite5m + turnWrite1h);
        totalUsage.cacheWrite5mTokens += turnWrite5m;
        totalUsage.cacheWrite1hTokens += turnWrite1h;
      }

      messages.push(response.message);

      const toolCalls = response.message.toolCalls ?? [];
      await safeEmit({
        type: "model_responded",
        sessionId,
        step,
        timestamp: Date.now(),
        model: config.model,
        channel: config.provider.name,
        durationMs: modelDurationMs,
        finishReason: response.finishReason,
        usage: !usageValid || ttlConflict ? { ...response.usage, missing: true } : response.usage,
        contentPreview: response.message.content.slice(0, 120),
        toolCallCount: toolCalls.length,
      });

      if (config.signal?.aborted) {
        for (const call of toolCalls) {
          messages.push({
            role: "tool",
            toolCallId: call.id,
            toolName: call.name,
            content: "[ABORTED] Operation aborted after model response.",
            isError: true,
            provenance: "tool_output",
          });
        }
        return finish("aborted", response.message.content, "Run aborted after model response");
      }

      // Truncated tool-call safety guard (Ch02): when `finishReason === "length"`,
      // streamed tool-call JSON may have been salvaged into a syntactically valid
      // but semantically incomplete payload. Reject the entire batch with paired
      // error tool results—NEVER execute side effects from a truncated response.
      if (response.finishReason === "length" && toolCalls.length > 0) {
        for (const call of toolCalls) {
          messages.push({
            role: "tool",
            toolCallId: call.id,
            toolName: call.name,
            content: `[TRUNCATED_TOOL_CALL] Tool call "${call.name}" was NOT executed because model output hit maxTokens (finishReason=length) and arguments may be incomplete. Re-issue with complete arguments.`,
            isError: true,
            provenance: "tool_output",
          });
        }
        if (config.signal?.aborted) {
          return finish("aborted", response.message.content, "Run aborted after truncated tool batch");
        }
        if (step < maxSteps) {
          const pendingSteers = config.steeringQueue?.drainSteering() ?? [];
          if (pendingSteers.length > 0) {
            stopHookActive = false;
            messages.push(...pendingSteers);
          }
        }
        continue;
      }

      // Abnormal non-recoverable finish guard (Ch01/Ch02): NEVER execute tool calls
      // emitted alongside `content_filter` or `error`. Append paired error tool results
      // so the message transcript remains structurally valid, then fail closed.
      if (
        (response.finishReason === "content_filter" || response.finishReason === "error") &&
        toolCalls.length > 0
      ) {
        for (const call of toolCalls) {
          messages.push({
            role: "tool",
            toolCallId: call.id,
            toolName: call.name,
            content: `[ABNORMAL_MODEL_FINISH] Tool call "${call.name}" was NOT executed because model terminated abnormally (finishReason=${response.finishReason}).`,
            isError: true,
            provenance: "tool_output",
          });
        }
        return finish(
          "error",
          response.message.content,
          `Model terminated abnormally with tool calls (finishReason=${response.finishReason})`
        );
      }

      // Terminal non-tool outcomes: distinguish normal stop from truncation/error,
      // and check steering -> onTurnEnd (Stop Hook) -> followUp before exiting.
      if (toolCalls.length === 0) {
        if (response.finishReason === "length") {
          return finish(
            "truncated",
            response.message.content,
            "Model output was truncated by maxTokens limit (finishReason=length)"
          );
        }
        if (
          response.finishReason === "content_filter" ||
          response.finishReason === "error" ||
          response.finishReason === "tool_calls"
        ) {
          return finish(
            "error",
            response.message.content,
            `Model terminated abnormally (finishReason=${response.finishReason}, toolCalls=0)`
          );
        }

        if (config.signal?.aborted) {
          return finish("aborted", response.message.content, "Run aborted before exit checks");
        }

        // 1. Mid-run steering arrived while the assistant was responding -> continue immediately
        //    (never drain on the final step where no subsequent model call can run).
        if ((config.steeringQueue?.peek().steering.length ?? 0) > 0) {
          if (step >= maxSteps) {
            return finish(
              "max_steps",
              response.message.content,
              `Reached maxSteps (${maxSteps}) with pending steering message still queued`
            );
          }
          const steeringMsgs = config.steeringQueue!.drainSteering();
          stopHookActive = false;
          messages.push(...steeringMsgs);
          continue;
        }

        // 2. Stop Hook (`onTurnEnd`) may request a self-verification continuation turn.
        //    Keep `stopHookActive = true` across tool calls inside that continuation turn!
        if (config.hooks?.onTurnEnd) {
          const decision = await config.hooks.onTurnEnd({
            sessionId,
            step,
            assistantMessage: response.message,
            messages,
            stopHookActive,
          });
          if (config.signal?.aborted) {
            return finish("aborted", response.message.content, "Run aborted during onTurnEnd hook");
          }
          // Re-check steering that arrived while async `onTurnEnd` was awaiting!
          if ((config.steeringQueue?.peek().steering.length ?? 0) > 0) {
            if (step >= maxSteps) {
              return finish(
                "max_steps",
                response.message.content,
                `Reached maxSteps (${maxSteps}) with pending steering message still queued`
              );
            }
            const lateSteers = config.steeringQueue!.drainSteering();
            stopHookActive = false;
            messages.push(...lateSteers);
            continue;
          }
          if (decision.action === "continue") {
            if (step >= maxSteps) {
              return finish(
                "max_steps",
                response.message.content,
                `Reached maxSteps (${maxSteps}) when onTurnEnd requested continuation`
              );
            }
            stopHookActive = true;
            if (decision.injectMessage) {
              messages.push(decision.injectMessage);
            }
            continue;
          }
        }
        stopHookActive = false;

        if (config.signal?.aborted) {
          return finish("aborted", response.message.content, "Run aborted before draining follow-up");
        }

        // 3. Follow-up queue runs ONLY after the agent would otherwise finish cleanly,
        //    and ONLY if step budget remains (leaving follow-ups intact for a next run otherwise).
        if (step < maxSteps && (config.steeringQueue?.peek().followUp.length ?? 0) > 0) {
          const followUpMsgs = config.steeringQueue!.drainFollowUp();
          messages.push(...followUpMsgs);
          continue;
        }

        return finish("completed", response.message.content);
      }

      // Track paired tool results for this assistant batch so ANY abort path guarantees
      // zero orphaned tool_call IDs in `messages`.
      const pairedCallIds = new Set<string>();
      const pushToolResult = (msg: Message & { readonly toolCallId: string }): void => {
        pairedCallIds.add(msg.toolCallId);
        messages.push(msg);
      };
      const pairAllRemainingAsAborted = (reason: string): void => {
        for (const call of toolCalls) {
          if (!pairedCallIds.has(call.id)) {
            pushToolResult({
              role: "tool",
              toolCallId: call.id,
              toolName: call.name,
              content: reason,
              isError: true,
              provenance: "tool_output",
            });
          }
        }
      };

      // Record every model-requested tool call BEFORE doom-loop / policy / validation checks
      // so trajectory audit graders observe attempted forbidden or nonexistent tools identically
      // whether inspecting `events` or `result.messages`.
      for (const call of toolCalls) {
        await safeEmit({
          type: "tool_call_requested",
          sessionId,
          step,
          timestamp: Date.now(),
          toolCall: call,
        });
      }
      if (config.signal?.aborted) {
        pairAllRemainingAsAborted("[ABORTED] Operation aborted after recording requested tool calls.");
        return finish("aborted", response.message.content, "Run aborted after recording requested tool calls");
      }

      // Doom-loop guard: identical consecutive tool calls indicate a stuck model.
      // Pair every unexecuted tool call in this batch with an explicit error tool result
      // so persisted/reused histories never contain orphaned tool_use IDs.
      const sig = signatureOf(toolCalls);
      if (sig === lastSignature) {
        repeatCount++;
        if (repeatCount >= maxRepeated) {
          pairAllRemainingAsAborted(
            `[DOOM_LOOP_ABORTED] Repeated identical tool call sequence (${repeatCount}x) halted by doom-loop guard.`
          );
          return finish(
            "doom_loop",
            response.message.content,
            `Detected identical tool call sequence repeated ${repeatCount} times`
          );
        }
      } else {
        lastSignature = sig;
        repeatCount = 1;
      }

      // Phase A: Pre-authorize all tool calls in this batch with `phase: "precheck"` BEFORE
      // running any side effects or emitting `tool_call_started` (never consumes single-use grants).
      // Phase B then performs the final `phase: "execute"` authorization/claim right after the
      // last async wait (`tool_call_started`) and immediately before `registered.execute()` so
      // mid-flight revocation, cancellation, expiry, or concurrent retries cannot slip through.
      const isMultiCallBatch = toolCalls.length > 1;
      const prepared: Array<
        | { readonly kind: "execute"; readonly rawCall: ToolCall; readonly call: ToolCall }
        | { readonly kind: "denied"; readonly call: ToolCall; readonly reason: string }
      > = [];

      try {
        for (const call of toolCalls) {
          if (config.signal?.aborted) {
            pairAllRemainingAsAborted("[ABORTED] Operation aborted before tool pre-authorization.");
            return finish("aborted", "", "Run aborted during tool pre-authorization");
          }
          const rawCallSnapshot: ToolCall = {
            ...call,
            arguments: structuredClone(call.arguments),
          };
          if (config.hooks?.preToolUse) {
            const decision = await config.hooks.preToolUse({
              sessionId,
              step,
              toolCall: { ...rawCallSnapshot, arguments: structuredClone(rawCallSnapshot.arguments) },
              messages,
              phase: "precheck",
            });
            if (config.signal?.aborted) {
              pairAllRemainingAsAborted("[ABORTED] Operation aborted during tool pre-authorization.");
              return finish("aborted", "", "Run aborted during tool pre-authorization");
            }

            if (decision.action === "ask_human") {
              await safeEmit({
                type: "tool_call_blocked",
                sessionId,
                step,
                timestamp: Date.now(),
                toolCall: call,
                reason: decision.reason,
                requiresApproval: true,
              });
              if (config.signal?.aborted) {
                pairAllRemainingAsAborted("[ABORTED] Operation aborted during approval block.");
                return finish("aborted", "", "Run aborted during approval block");
              }
              return finish("interrupted_for_approval", "", decision.reason);
            }

            if (decision.action === "deny") {
              await safeEmit({
                type: "tool_call_blocked",
                sessionId,
                step,
                timestamp: Date.now(),
                toolCall: call,
                reason: decision.reason,
                requiresApproval: false,
              });
              prepared.push({ kind: "denied", call, reason: decision.reason });
              continue;
            }

            const effectiveCall = decision.modifiedArgs
              ? { ...rawCallSnapshot, arguments: decision.modifiedArgs }
              : rawCallSnapshot;
            prepared.push({ kind: "execute", rawCall: rawCallSnapshot, call: effectiveCall });
          } else {
            prepared.push({ kind: "execute", rawCall: rawCallSnapshot, call: rawCallSnapshot });
          }
        }

        // Phase B: Execute pre-authorized tool calls sequentially, checking cancellation & live taint between each
        for (let i = 0; i < prepared.length; i++) {
          const item = prepared[i]!;
          if (config.signal?.aborted) {
            pairAllRemainingAsAborted("[ABORTED] Operation aborted before tool execution.");
            return finish("aborted", "", "Run aborted during tool execution batch");
          }

          if (item.kind === "denied") {
            pushToolResult({
              role: "tool",
              toolCallId: item.call.id,
              toolName: item.call.name,
              content: `[POLICY_DENIED] ${item.reason}`,
              isError: true,
              provenance: "tool_output",
            });
            continue;
          }

          let effectiveCall = item.call;
          if (isMultiCallBatch && config.hooks?.preToolUse) {
            const preDecision = await config.hooks.preToolUse({
              sessionId,
              step,
              toolCall: { ...item.rawCall, arguments: structuredClone(item.rawCall.arguments) },
              messages,
              phase: "precheck",
            });
            if (config.signal?.aborted) {
              pairAllRemainingAsAborted("[ABORTED] Operation aborted during tool authorization.");
              return finish("aborted", "", "Run aborted during tool authorization");
            }
            if (preDecision.action === "ask_human") {
              await safeEmit({
                type: "tool_call_blocked",
                sessionId,
                step,
                timestamp: Date.now(),
                toolCall: effectiveCall,
                reason: preDecision.reason,
                requiresApproval: true,
              });
              if (config.signal?.aborted) {
                pairAllRemainingAsAborted("[ABORTED] Operation aborted during approval block.");
                return finish("aborted", "", "Run aborted during approval block");
              }
              return finish("interrupted_for_approval", "", preDecision.reason);
            }
            if (preDecision.action === "deny") {
              await safeEmit({
                type: "tool_call_blocked",
                sessionId,
                step,
                timestamp: Date.now(),
                toolCall: effectiveCall,
                reason: preDecision.reason,
                requiresApproval: false,
              });
              pushToolResult({
                role: "tool",
                toolCallId: effectiveCall.id,
                toolName: effectiveCall.name,
                content: `[POLICY_DENIED] ${preDecision.reason}`,
                isError: true,
                provenance: "tool_output",
              });
              continue;
            }
            effectiveCall = preDecision.modifiedArgs
              ? { ...item.rawCall, arguments: preDecision.modifiedArgs }
              : item.rawCall;
          }
          if (effectiveCall.rawArgumentsError) {
            pushToolResult({
              role: "tool",
              toolCallId: effectiveCall.id,
              toolName: effectiveCall.name,
              content: `[INVALID_ARGUMENTS] ${effectiveCall.rawArgumentsError}`,
              isError: true,
              provenance: "tool_output",
            });
            continue;
          }

          const registered = toolMap.get(effectiveCall.name);
          if (!registered || registered.definition.deferred) {
            pushToolResult({
              role: "tool",
              toolCallId: effectiveCall.id,
              toolName: effectiveCall.name,
              content: `[TOOL_NOT_FOUND] Unknown tool "${effectiveCall.name}". Available: ${activeToolNames.join(
                ", "
              )}`,
              isError: true,
              provenance: "tool_output",
            });
            continue;
          }

          const validationError = validateToolArgs(registered.definition, effectiveCall.arguments);
          if (validationError) {
            pushToolResult({
              role: "tool",
              toolCallId: effectiveCall.id,
              toolName: effectiveCall.name,
              content: `[INVALID_ARGUMENTS] ${validationError}`,
              isError: true,
              provenance: "tool_output",
            });
            continue;
          }

          await safeEmit({
            type: "tool_call_started",
            sessionId,
            step,
            timestamp: Date.now(),
            toolCall: effectiveCall,
          });
          if (config.signal?.aborted) {
            pairAllRemainingAsAborted("[ABORTED] Operation aborted before tool execution.");
            return finish("aborted", "", "Run aborted before tool execution");
          }

          // Final execution-boundary authorization & single-use grant claim AFTER the last async
          // wait (`tool_call_started`) and synchronously before `registered.execute()` when hooks are sync.
          // Always re-evaluate from `item.rawCall` so non-idempotent `modifiedArgs` hooks NEVER stack twice.
          if (config.hooks?.preToolUse) {
            const maybeDecision = config.hooks.preToolUse({
              sessionId,
              step,
              toolCall: { ...item.rawCall, arguments: structuredClone(item.rawCall.arguments) },
              messages,
              phase: "execute",
            });
            const execDecision: PreToolDecision =
              maybeDecision !== null &&
              typeof maybeDecision === "object" &&
              "then" in maybeDecision &&
              typeof (maybeDecision as { then?: unknown }).then === "function"
                ? await maybeDecision
                : (maybeDecision as PreToolDecision);
            if (config.signal?.aborted) {
              pairAllRemainingAsAborted("[ABORTED] Operation aborted during tool authorization.");
              return finish("aborted", "", "Run aborted during tool authorization");
            }
            if (execDecision.action === "ask_human") {
              await safeEmit({
                type: "tool_call_blocked",
                sessionId,
                step,
                timestamp: Date.now(),
                toolCall: effectiveCall,
                reason: execDecision.reason,
                requiresApproval: true,
              });
              if (config.signal?.aborted) {
                pairAllRemainingAsAborted("[ABORTED] Operation aborted during approval block.");
                return finish("aborted", "", "Run aborted during approval block");
              }
              return finish("interrupted_for_approval", "", execDecision.reason);
            }
            if (execDecision.action === "deny") {
              await safeEmit({
                type: "tool_call_blocked",
                sessionId,
                step,
                timestamp: Date.now(),
                toolCall: effectiveCall,
                reason: execDecision.reason,
                requiresApproval: false,
              });
              pushToolResult({
                role: "tool",
                toolCallId: effectiveCall.id,
                toolName: effectiveCall.name,
                content: `[POLICY_DENIED] ${execDecision.reason}`,
                isError: true,
                provenance: "tool_output",
              });
              continue;
            }
            effectiveCall = execDecision.modifiedArgs
              ? { ...item.rawCall, arguments: execDecision.modifiedArgs }
              : item.rawCall;
            if (execDecision.modifiedArgs) {
              const postModValidationError = validateToolArgs(registered.definition, effectiveCall.arguments);
              if (postModValidationError) {
                pushToolResult({
                  role: "tool",
                  toolCallId: effectiveCall.id,
                  toolName: effectiveCall.name,
                  content: `[INVALID_ARGUMENTS] ${postModValidationError}`,
                  isError: true,
                  provenance: "tool_output",
                });
                continue;
              }
            }
          }

          const startedAt = Date.now();
          let result;
          try {
            result = await registered.execute(effectiveCall.arguments, {
              sessionId,
              step,
              workspaceRoot: config.workspaceRoot,
              signal: config.signal,
            });
          } catch (err) {
            if (config.signal?.aborted) {
              pairAllRemainingAsAborted("[ABORTED] Tool execution aborted by caller signal.");
              return finish("aborted", "", "Tool execution aborted by caller signal");
            }
            result = {
              output: `[TOOL_EXECUTION_ERROR] ${err instanceof Error ? err.message : String(err)}`,
              isError: true,
              provenance: "tool_output" as const,
            };
          }
          const durationMs = Date.now() - startedAt;

          result = { ...result, output: truncateToolOutput(result.output, maxOutputChars) };

          if (config.hooks?.postToolUse) {
            result = await config.hooks.postToolUse({
              sessionId,
              step,
              toolCall: effectiveCall,
              result,
              durationMs,
            });
          }

          await safeEmit({
            type: "tool_call_completed",
            sessionId,
            step,
            timestamp: Date.now(),
            toolCall: effectiveCall,
            result,
            durationMs,
          });

          pushToolResult({
            role: "tool",
            toolCallId: effectiveCall.id,
            toolName: effectiveCall.name,
            content: result.output,
            isError: result.isError,
            offloadedPath: result.offloadedPath,
            provenance: result.provenance ?? "tool_output",
          });
        }
      } catch (batchErr) {
        if (config.signal?.aborted) {
          pairAllRemainingAsAborted("[ABORTED] Operation aborted during tool batch hook.");
          return finish("aborted", "", "Run aborted by caller signal");
        }
        throw batchErr;
      }

      // Safe steering injection point: AFTER the complete tool batch has paired
      // every tool_call with its tool_result, before starting the next model turn.
      if (config.signal?.aborted) {
        return finish("aborted", "", "Run aborted after completing tool batch");
      }
      if (step < maxSteps) {
        const midRunSteers = config.steeringQueue?.drainSteering() ?? [];
        if (midRunSteers.length > 0) {
          stopHookActive = false;
          messages.push(...midRunSteers);
        }
      }
    }

    return finish("max_steps", "", `Reached maxSteps (${maxSteps}) without completion`);
  } catch (err) {
    if (config.signal?.aborted) {
      // Ensure NO assistant(toolCalls) message is ever left with unpaired tool_use IDs
      // even if an observer (e.g. `model_responded`) threw after aborting.
      let lastAssistantIdx = -1;
      for (let idx = messages.length - 1; idx >= 0; idx--) {
        if (messages[idx]!.role === "assistant") {
          lastAssistantIdx = idx;
          break;
        }
        if (messages[idx]!.role !== "tool") break;
      }
      if (lastAssistantIdx >= 0) {
        const assistantMsg = messages[lastAssistantIdx]!;
        const calls = assistantMsg.toolCalls ?? [];
        if (calls.length > 0) {
          const existingToolIds = new Set<string>();
          for (let idx = lastAssistantIdx + 1; idx < messages.length; idx++) {
            const m = messages[idx]!;
            if (m.role === "tool" && m.toolCallId) existingToolIds.add(m.toolCallId);
          }
          for (const call of calls) {
            if (!existingToolIds.has(call.id)) {
              messages.push({
                role: "tool",
                toolCallId: call.id,
                toolName: call.name,
                content: "[ABORTED] Operation aborted before tool batch completed.",
                isError: true,
                provenance: "tool_output",
              });
            }
          }
        }
      }
      return finish("aborted", "", "Run aborted by caller signal");
    }
    const msg = err instanceof Error ? err.message : String(err);
    return finish("error", "", `Harness hook or observer failed: ${msg}`);
  }
}
