/**
 * Programmatic Tool Calling (PTC) Bridge (Ch04).
 *
 * Models Anthropic's Programmatic Tool Calling architecture:
 * 1. Tools explicitly opt in via `allowedCallers` ("direct" vs "code_execution").
 * 2. Inside a sandboxed execution container (e.g., Firecracker/gVisor in production),
 *    model-authored code invokes registered tools concurrently (`Promise.all`) and
 *    filters/aggregates raw intermediate payloads locally.
 * 3. Intermediate tool responses NEVER enter the LLM context window—only the final
 *    distilled output returns to the model, slashing both latency and token overhead.
 */

import type { RegisteredTool, ToolExecutionContext } from "../core/types.js";
import { truncateToolOutput, validateToolArgs } from "./registry.js";

export type ToolCallerKind = "direct" | "code_execution";

export interface PtcCapableTool extends RegisteredTool {
  /** Mirrors Anthropic's `allowed_callers` capability gate (default: ["direct"]). */
  readonly allowedCallers?: readonly ToolCallerKind[];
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
   * Runs a programmatic orchestration routine with strict `allowedCallers` gating.
   * Note: In multi-tenant production, `program` MUST execute inside an isolated
   * MicroVM / container sandbox (Ch06), communicating with this host bridge over RPC.
   */
  async runProgram(
    program: PtcProgram,
    ctx: ToolExecutionContext,
    maxFinalOutputChars = 4000
  ): Promise<PtcRunReport> {
    let toolCallsExecuted = 0;
    let rawIntermediateBytes = 0;

    const callTool = async (name: string, args: Record<string, unknown>): Promise<string> => {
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
      const err = validateToolArgs(tool.definition, args);
      if (err) {
        throw new Error(`[PTC_INVALID_ARGUMENTS] ${err}`);
      }

      toolCallsExecuted++;
      const res = await tool.execute(args, ctx);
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
