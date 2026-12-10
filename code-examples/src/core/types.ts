/**
 * Core types for the progressive Agent Harness (Ch01–Ch02).
 * Every higher layer (context, tools, sandboxes, runtime, security, evals)
 * builds directly on these minimal contracts.
 */

export type Role = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

export interface Message {
  readonly role: Role;
  readonly content: string;
  readonly toolCalls?: readonly ToolCall[];
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly isError?: boolean;
  /** Optional taint / provenance tag used by Ch09 capability policy checks. */
  readonly provenance?: "trusted_user" | "system" | "untrusted_external" | "tool_output";
}

export interface JsonSchemaProperty {
  readonly type: "string" | "number" | "boolean" | "object" | "array";
  readonly description: string;
  readonly enum?: readonly string[];
  readonly items?: JsonSchemaProperty;
}

export interface ToolParametersSchema {
  readonly type: "object";
  readonly properties: Record<string, JsonSchemaProperty>;
  readonly required?: readonly string[];
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: ToolParametersSchema;
  /** Declares whether the tool mutates external state or only reads. */
  readonly sideEffect?: "read_only" | "write_local" | "external_network" | "irreversible";
  /** Optional: if true, tool schema is deferred until discovered via Tool Search (Ch04). */
  readonly deferred?: boolean;
}

export interface ToolExecutionContext {
  readonly sessionId: string;
  readonly step: number;
  readonly workspaceRoot?: string;
  readonly signal?: AbortSignal;
}

export interface ToolResult {
  readonly output: string;
  readonly isError?: boolean;
  /** Optional artifact path when large raw output was offloaded to disk (Ch03/Ch04). */
  readonly offloadedPath?: string;
  readonly provenance?: "tool_output" | "untrusted_external";
  readonly metadata?: Record<string, unknown>;
}

export interface RegisteredTool {
  readonly definition: ToolDefinition;
  execute(args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<ToolResult>;
}

export interface ModelRequest {
  readonly model: string;
  readonly systemPrompt: string;
  readonly messages: readonly Message[];
  readonly tools: readonly ToolDefinition[];
  readonly temperature?: number;
  readonly maxTokens?: number;
}

export interface ModelResponse {
  readonly message: Message;
  readonly finishReason: "stop" | "tool_calls" | "length" | "error";
  readonly usage: TokenUsage;
}

export interface ModelProvider {
  readonly name: string;
  generate(request: ModelRequest, signal?: AbortSignal): Promise<ModelResponse>;
}

export type StopReason =
  | "completed"
  | "max_steps"
  | "doom_loop"
  | "budget_exceeded"
  | "aborted"
  | "interrupted_for_approval"
  | "error";

export interface AgentRunResult {
  readonly sessionId: string;
  readonly stopReason: StopReason;
  readonly finalOutput: string;
  readonly messages: readonly Message[];
  readonly steps: number;
  readonly totalUsage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  };
  readonly errorMessage?: string;
}
