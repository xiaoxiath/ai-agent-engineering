/**
 * ACI Tool Registry with Deferred Tool Search & Code-Mode Composition (Ch04).
 *
 * Implements three 2026 best practices:
 * 1. Poka-Yoke schema validation returning actionable error hints instead of crashing.
 * 2. Deferred Tool Loading (`tool_search`) so hundreds of tools do not bloat context.
 * 3. Bounded output truncation so a single verbose tool call cannot flood context.
 */

import type {
  RegisteredTool,
  ToolDefinition,
  ToolExecutionContext,
  ToolResult,
} from "../core/types.js";

export function validateToolArgs(
  def: ToolDefinition,
  args: Record<string, unknown>
): string | null {
  const required = def.parameters.required ?? [];
  for (const reqKey of required) {
    if (args[reqKey] === undefined || args[reqKey] === null) {
      return `Missing required parameter "${reqKey}". Expected schema properties: ${Object.keys(
        def.parameters.properties
      ).join(", ")}.`;
    }
  }

  for (const [key, val] of Object.entries(args)) {
    const prop = def.parameters.properties[key];
    if (!prop) continue;
    if (prop.type === "string" && typeof val !== "string") {
      return `Parameter "${key}" must be a string, got ${typeof val}.`;
    }
    if (prop.type === "number" && typeof val !== "number") {
      return `Parameter "${key}" must be a number, got ${typeof val}.`;
    }
    if (prop.type === "boolean" && typeof val !== "boolean") {
      return `Parameter "${key}" must be a boolean, got ${typeof val}.`;
    }
    if (prop.type === "array" && !Array.isArray(val)) {
      return `Parameter "${key}" must be an array, got ${typeof val}.`;
    }
    if (prop.enum && typeof val === "string" && !prop.enum.includes(val)) {
      return `Parameter "${key}" must be one of [${prop.enum.join(", ")}], got "${val}".`;
    }
  }

  return null;
}

export function truncateToolOutput(output: string, maxChars = 6000): string {
  if (output.length <= maxChars) return output;
  const headSize = Math.floor(maxChars * 0.7);
  const tailSize = maxChars - headSize;
  const omitted = output.length - maxChars;
  return (
    output.slice(0, headSize) +
    `\n\n... [TRUNCATED ${omitted} chars; narrow your query or inspect by line range] ...\n\n` +
    output.slice(-tailSize)
  );
}

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();

  register(tool: RegisteredTool): void {
    this.tools.set(tool.definition.name, tool);
  }

  get(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  /** Returns active (non-deferred) tools sorted deterministically for KV Cache stability. */
  getActiveTools(): RegisteredTool[] {
    return [...this.tools.values()]
      .filter((t) => !t.definition.deferred)
      .sort((a, b) => a.definition.name.localeCompare(b.definition.name));
  }

  /** Returns all tools including deferred ones, usable by a search/dispatch proxy. */
  getAllTools(): RegisteredTool[] {
    return [...this.tools.values()].sort((a, b) =>
      a.definition.name.localeCompare(b.definition.name)
    );
  }

  /** Keyword search over deferred tool names & descriptions (Deferred Tool Discovery). */
  searchDeferred(query: string, limit = 5): ToolDefinition[] {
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
      .sort((a, b) => b.score - a.score || a.def.name.localeCompare(b.def.name));

    return scored.slice(0, limit).map((x) => x.def);
  }

  /** Creates a pair of meta-tools (`tool_search` + `tool_invoke`) to avoid schema bloat. */
  createDeferredMetaTools(maxOutputChars = 6000): RegisteredTool[] {
    const searchTool: RegisteredTool = {
      definition: {
        name: "tool_search",
        description:
          "Search deferred tools by keyword and return their exact JSON parameter schemas before invoking them.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Keywords describing the needed capability" },
            limit: { type: "number", description: "Max matching tools to return (default 5)" },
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
        const toolArgs = (args.arguments ?? {}) as Record<string, unknown>;
        return this.executeChecked(name, toolArgs, ctx, maxOutputChars);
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
