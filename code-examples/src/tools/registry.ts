/**
 * ACI Tool Registry with Deferred Tool Search & Policy-Checked Proxy Execution (Ch04).
 *
 * Implements three 2026 best practices:
 * 1. Poka-Yoke schema validation (rejecting unknown keys, wrong types, NaN, non-object args).
 * 2. Deferred Tool Loading (`tool_search` + `tool_invoke`) with target-level authorization
 *    so proxied deferred tools NEVER bypass `preToolUse` security/approval hooks.
 * 3. Strictly bounded output truncation guaranteeing `output.length <= maxChars`.
 */

import type { PreToolDecision } from "../core/hooks.js";
import type {
  RegisteredTool,
  ToolCall,
  ToolDefinition,
  ToolExecutionContext,
  ToolResult,
} from "../core/types.js";

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function validateToolArgs(
  def: ToolDefinition,
  args: Record<string, unknown>
): string | null {
  const allowedKeys = Object.keys(def.parameters.properties);
  const allowedSet = new Set(allowedKeys);
  const required = def.parameters.required ?? [];

  for (const reqKey of required) {
    if (args[reqKey] === undefined || args[reqKey] === null) {
      return `Missing required parameter "${reqKey}". Allowed parameters: ${
        allowedKeys.join(", ") || "(none)"
      }.`;
    }
  }

  for (const [key, val] of Object.entries(args)) {
    if (!allowedSet.has(key)) {
      return `Unknown parameter "${key}". Allowed parameters: ${allowedKeys.join(", ") || "(none)"}.`;
    }
    const prop = def.parameters.properties[key];
    if (!prop) continue;
    if (prop.type === "string" && typeof val !== "string") {
      return `Parameter "${key}" must be a string, got ${typeof val}.`;
    }
    if (prop.type === "number" && (typeof val !== "number" || !Number.isFinite(val))) {
      return `Parameter "${key}" must be a finite number, got ${String(val)}.`;
    }
    if (prop.type === "boolean" && typeof val !== "boolean") {
      return `Parameter "${key}" must be a boolean, got ${typeof val}.`;
    }
    if (prop.type === "array" && !Array.isArray(val)) {
      return `Parameter "${key}" must be an array, got ${typeof val}.`;
    }
    if (prop.type === "object" && (val === null || typeof val !== "object" || Array.isArray(val))) {
      return `Parameter "${key}" must be a plain object, got ${Array.isArray(val) ? "array" : typeof val}.`;
    }
    if (prop.enum && typeof val === "string" && !prop.enum.includes(val)) {
      return `Parameter "${key}" must be one of [${prop.enum.join(", ")}], got "${val}".`;
    }
  }

  return null;
}

export function truncateToolOutput(output: string, maxChars = 6000): string {
  if (maxChars <= 0) return "";
  if (output.length <= maxChars) return output;
  const markerTemplate = (omitted: number) =>
    `\n\n... [TRUNCATED ${omitted} chars; narrow your query or inspect by line range] ...\n\n`;
  const maxMarkerLen = markerTemplate(output.length).length;
  if (maxChars <= maxMarkerLen + 10) {
    return output.slice(0, maxChars);
  }
  const budget = maxChars - maxMarkerLen;
  const headSize = Math.floor(budget * 0.7);
  const tailSize = budget - headSize;
  const omitted = output.length - headSize - tailSize;
  const result = output.slice(0, headSize) + markerTemplate(omitted) + output.slice(-tailSize);
  return result.length <= maxChars ? result : result.slice(0, maxChars);
}

export interface DeferredMetaToolOptions {
  readonly maxOutputChars?: number;
  /**
   * Required fail-closed authorizer evaluated against the INNER deferred target tool
   * before execution. Prevents `tool_invoke` from bypassing `preToolUse` deny/approval/taint rules.
   */
  readonly authorizeTarget: (
    targetCall: ToolCall,
    ctx: ToolExecutionContext
  ) => Promise<PreToolDecision> | PreToolDecision;
}

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();

  register(tool: RegisteredTool): void {
    if (this.tools.has(tool.definition.name)) {
      throw new Error(`Duplicate tool registration in ToolRegistry: "${tool.definition.name}"`);
    }
    this.tools.set(tool.definition.name, tool);
  }

  get(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  /** Returns active (non-deferred) tools sorted by code point for KV Cache stability. */
  getActiveTools(): RegisteredTool[] {
    return [...this.tools.values()]
      .filter((t) => !t.definition.deferred)
      .sort((a, b) => compareCodePoint(a.definition.name, b.definition.name));
  }

  /** Returns all tools including deferred ones, sorted deterministically. */
  getAllTools(): RegisteredTool[] {
    return [...this.tools.values()].sort((a, b) =>
      compareCodePoint(a.definition.name, b.definition.name)
    );
  }

  /** Keyword search over deferred tool names & descriptions (Deferred Tool Discovery). */
  searchDeferred(query: string, limit = 5): ToolDefinition[] {
    const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 20);
    const terms = query
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 0);
    const scored = [...this.tools.values()]
      .filter((t) => t.definition.deferred)
      .map((t) => {
        const hay = `${t.definition.name} ${t.definition.description}`.toLowerCase();
        const score = terms.reduce((acc, term) => acc + (hay.includes(term) ? 1 : 0), 0);
        return { def: t.definition, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || compareCodePoint(a.def.name, b.def.name));

    return scored.slice(0, safeLimit).map((x) => x.def);
  }

  /** Creates a pair of meta-tools (`tool_search` + `tool_invoke`) with mandatory target authorization. */
  createDeferredMetaTools(options: DeferredMetaToolOptions): RegisteredTool[] {
    const maxOutputChars = options.maxOutputChars ?? 6000;

    const searchTool: RegisteredTool = {
      definition: {
        name: "tool_search",
        description:
          "Search deferred tools by keyword and return their exact JSON parameter schemas before invoking them.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Keywords describing the needed capability" },
            limit: { type: "number", description: "Max matching tools to return (1-20, default 5)" },
          },
          required: ["query"],
        },
        sideEffect: "read_only",
      },
      execute: async (args) => {
        const query = String(args.query ?? "");
        const limit = typeof args.limit === "number" ? args.limit : 5;
        const matches = this.searchDeferred(query, limit);
        if (matches.length === 0) {
          return { output: `No deferred tools matched "${query}".` };
        }
        return { output: JSON.stringify(matches, null, 2) };
      },
    };

    const invokeTool: RegisteredTool = {
      definition: {
        name: "tool_invoke",
        description:
          "Invoke a discovered deferred tool by exact name and JSON arguments object.",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "Exact deferred tool name from tool_search" },
            arguments: { type: "object", description: "Arguments object matching tool schema" },
          },
          required: ["name", "arguments"],
        },
        sideEffect: "write_local",
      },
      execute: async (args, ctx) => {
        const name = String(args.name ?? "");
        if (name === "tool_invoke" || name === "tool_search") {
          return {
            output: `[POLICY_DENIED] Meta-tool "${name}" cannot be invoked recursively via tool_invoke.`,
            isError: true,
          };
        }
        const tool = this.tools.get(name);
        if (!tool || !tool.definition.deferred) {
          return {
            output: `[TOOL_NOT_FOUND] Unknown or non-deferred tool "${name}". Call tool_search first.`,
            isError: true,
          };
        }
        const rawArgs = args.arguments;
        if (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
          return {
            output: `[INVALID_ARGUMENTS] Parameter "arguments" must be a plain object.`,
            isError: true,
          };
        }

        let targetArgs = rawArgs as Record<string, unknown>;
        if (typeof options.authorizeTarget !== "function") {
          return {
            output: `[POLICY_DENIED] Deferred tool "${name}" blocked: authorizeTarget hook is required.`,
            isError: true,
          };
        }
        const decision = await options.authorizeTarget(
          { id: `deferred:${ctx.step}:${name}`, name, arguments: targetArgs },
          ctx
        );
        if (decision.action === "deny") {
          return { output: `[POLICY_DENIED] ${decision.reason}`, isError: true };
        }
        if (decision.action === "ask_human") {
          return {
            output: `[APPROVAL_REQUIRED] ${decision.reason}`,
            isError: true,
            metadata: { requiresApproval: true, targetTool: name },
          };
        }
        if (decision.modifiedArgs) {
          targetArgs = decision.modifiedArgs;
        }

        return this.executeChecked(name, targetArgs, ctx, maxOutputChars);
      },
    };

    return [searchTool, invokeTool];
  }

  async executeChecked(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
    maxOutputChars = 6000
  ): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return { output: `[TOOL_NOT_FOUND] Unknown tool "${name}".`, isError: true };
    }
    const validationError = validateToolArgs(tool.definition, args);
    if (validationError) {
      return { output: `[INVALID_ARGUMENTS] ${validationError}`, isError: true };
    }
    const res = await tool.execute(args, ctx);
    return { ...res, output: truncateToolOutput(res.output, maxOutputChars) };
  }
}
