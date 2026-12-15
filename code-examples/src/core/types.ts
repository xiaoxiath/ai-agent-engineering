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
  /** Populated when the wire provider emitted malformed JSON arguments. */
  readonly rawArgumentsError?: string;
}

/**
 * Normalized token usage contract across providers:
 * - `inputTokens` represents TOTAL input tokens (uncached + cacheRead + cacheWrite),
 *   matching OpenAI (`prompt_tokens`) and OpenTelemetry GenAI conventions.
 * - Adapters for Anthropic (whose raw `input_tokens` excludes cache reads/writes)
 *   MUST sum `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`.
 */
export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly cacheWrite5mTokens?: number; // Anthropic 5m = 1.25x
  readonly cacheWrite1hTokens?: number; // Anthropic 1h = 2.0x
  readonly missing?: boolean; // true when upstream omitted usage telemetry
}

/**
 * Provider-native opaque reasoning block (Ch01 / Ch12):
 * preserves Anthropic `thinking`/`redacted_thinking` signatures, OpenAI Responses
 * `reasoning.encrypted_content`, or Gemini `thoughtSignature` within the same
 * provider family—and MUST be stripped when crossing provider families.
 */
export interface OpaqueReasoningBlock {
  readonly providerFamily: "anthropic" | "openai_responses" | "gemini" | string;
  readonly kind: "thinking" | "redacted_thinking" | "encrypted_reasoning" | "thought_signature";
  readonly opaque: unknown;
  readonly signature?: string;
}

/** Structured handoff state carried across repeated Tier-2 context compactions (Ch03). */
export interface CompactionHandoffState {
  readonly objectives: readonly string[];
  readonly recentFailures: readonly string[];
  readonly offloadedPointers: readonly string[];
  readonly completedActions: readonly string[];
}

export interface Message {
  readonly role: Role;
  readonly content: string;
  readonly toolCalls?: readonly ToolCall[];
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly isError?: boolean;
  /** Optional disk pointer preserved across Tier-1/Tier-2 compaction when raw output was offloaded. */
  readonly offloadedPath?: string;
  /** Provenance / taint tag used by Ch09 capability policy checks. */
  readonly provenance?: "trusted_user" | "system" | "untrusted_external" | "tool_output";
  /** Monotonic taint carry-over set when a compacted summary absorbed private-data tool outputs. */
  readonly taintedPrivateData?: boolean;
  /** Tool names absorbed into a compacted summary (for monotonic security auditing). */
  readonly compactedToolNames?: readonly string[];
  /** Structured state preserved and merged across repeated Tier-2 compactions (Ch03). */
  readonly compactionSummary?: CompactionHandoffState;
  /** Optional provider-native opaque reasoning state carried across same-provider turns. */
  readonly reasoningBlocks?: readonly OpaqueReasoningBlock[];
  /** Optional Chat-Completions `reasoning_content` (e.g., DeepSeek Thinking Mode) replayed within the same provider. */
  readonly reasoningContent?: string;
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
  readonly finishReason: "stop" | "tool_calls" | "length" | "content_filter" | "error";
  readonly usage: TokenUsage;
}

export interface ModelProvider {
  readonly name: string;
  generate(request: ModelRequest, signal?: AbortSignal): Promise<ModelResponse>;
}

export type StopReason =
  | "completed"
  | "truncated"
  | "max_steps"
  | "doom_loop"
  | "budget_exceeded"
  | "hook_aborted"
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
    cacheWrite5mTokens?: number;
    cacheWrite1hTokens?: number;
  };
  readonly errorMessage?: string;
}
