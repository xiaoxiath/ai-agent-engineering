/**
 * Deterministic ScriptedModelProvider (for offline demos & reproducible evals)
 * plus a minimal zero-dependency OpenAICompatibleProvider using native fetch.
 */

import type { ModelProvider, ModelRequest, ModelResponse, TokenUsage } from "./types.js";

export type ScriptedTurn =
  | ModelResponse
  | ((request: ModelRequest, turnIndex: number) => ModelResponse | Promise<ModelResponse>);

export class ScriptedModelProvider implements ModelProvider {
  readonly name = "scripted-mock";
  private readonly turns: ScriptedTurn[];
  private cursor = 0;
  readonly recordedRequests: ModelRequest[] = [];

  constructor(turns: readonly ScriptedTurn[]) {
    this.turns = [...turns];
  }

  async generate(request: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    // Deep-clone request snapshot so subsequent message pushes cannot mutate past recordings.
    const snapshot = structuredClone(request);
    this.recordedRequests.push(snapshot);
    const turn = this.turns[this.cursor];
    if (!turn) {
      throw new Error(
        `ScriptedModelProvider exhausted at turn ${this.cursor} (configured ${this.turns.length} turns)`
      );
    }
    const idx = this.cursor++;
    return typeof turn === "function" ? await turn(snapshot, idx) : turn;
  }
}

export interface OpenAICompatibleConfig {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly name?: string;
}

/**
 * Minimal real HTTP provider speaking the OpenAI Chat Completions wire format.
 * Readers can point this at OpenAI, OpenRouter, vLLM, or any compatible gateway.
 */
export class OpenAICompatibleProvider implements ModelProvider {
  readonly name: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(config: OpenAICompatibleConfig) {
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
    this.name = config.name ?? "openai-compatible";
  }

  async generate(request: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
    const wireMessages = [
      { role: "system", content: request.systemPrompt },
      ...request.messages.map((m) => {
        if (m.role === "tool") {
          return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
        }
        if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
          return {
            role: "assistant",
            content: m.content || null,
            tool_calls: m.toolCalls.map((tc) => ({
              id: tc.id,
              type: "function",
              function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
            })),
          };
        }
        return { role: m.role, content: m.content };
      }),
    ];

    const body: Record<string, unknown> = {
      model: request.model,
      messages: wireMessages,
      max_tokens: request.maxTokens,
    };
    // Omit `temperature` unless explicitly requested: reasoning models (e.g., GPT-5) reject `temperature: 0`.
    if (request.temperature !== undefined) {
      body.temperature = request.temperature;
    }

    if (request.tools.length > 0) {
      body.tools = request.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
    }

    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      const text = await res.text();
      throw Object.assign(new Error(`Model API HTTP ${res.status}: ${text.slice(0, 400)}`), {
        status: res.status,
        statusCode: res.status,
        code: `http_${res.status}`,
      });
    }

    const json = (await res.json()) as {
      choices: Array<{
        finish_reason: string;
        message: {
          content: string | null;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    };

    const choice = json.choices[0];
    if (!choice) throw new Error("Model API returned empty choices");

    const toolCalls = choice.message.tool_calls?.map((tc) => {
      try {
        const parsed: unknown = JSON.parse(tc.function.arguments || "{}");
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          return {
            id: tc.id,
            name: tc.function.name,
            arguments: {},
            rawArgumentsError: "Tool arguments JSON must decode to an object.",
          };
        }
        return {
          id: tc.id,
          name: tc.function.name,
          arguments: parsed as Record<string, unknown>,
        };
      } catch (err) {
        return {
          id: tc.id,
          name: tc.function.name,
          arguments: {},
          rawArgumentsError: `Malformed JSON arguments: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    });

    const hasPromptTokens =
      typeof json.usage?.prompt_tokens === "number" && Number.isFinite(json.usage.prompt_tokens);
    const hasCompletionTokens =
      typeof json.usage?.completion_tokens === "number" && Number.isFinite(json.usage.completion_tokens);
    const usageMissing = !json.usage || !hasPromptTokens || !hasCompletionTokens;
    const usage: TokenUsage = {
      inputTokens: hasPromptTokens ? json.usage!.prompt_tokens! : 0,
      outputTokens: hasCompletionTokens ? json.usage!.completion_tokens! : 0,
      cacheReadTokens: json.usage?.prompt_tokens_details?.cached_tokens ?? 0,
      ...(usageMissing ? { missing: true } : {}),
    };

    // Preserve abnormal upstream finish_reason FIRST—NEVER let presence of tool_calls
    // overwrite `length`, `content_filter`, or `error` into a normal `"tool_calls"` turn!
    const rawFinish = choice.finish_reason;
    let finishReason: ModelResponse["finishReason"];
    if (rawFinish === "length") {
      finishReason = "length";
    } else if (rawFinish === "content_filter") {
      finishReason = "content_filter";
    } else if (rawFinish === "tool_calls" || (rawFinish === "stop" && toolCalls && toolCalls.length > 0)) {
      finishReason = "tool_calls";
    } else if (rawFinish === "stop") {
      finishReason = "stop";
    } else {
      finishReason = "error";
    }

    return {
      message: {
        role: "assistant",
        content: choice.message.content ?? "",
        toolCalls: toolCalls && toolCalls.length > 0 ? toolCalls : undefined,
      },
      finishReason,
      usage,
    };
  }
}
