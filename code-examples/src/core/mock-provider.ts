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
            ...(m.reasoningContent !== undefined ? { reasoning_content: m.reasoningContent } : {}),
            tool_calls: m.toolCalls.map((tc) => ({
              id: tc.id,
              type: "function",
              function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
            })),
          };
        }
        return {
          role: m.role,
          content: m.content,
          ...(m.role === "assistant" && m.reasoningContent !== undefined
            ? { reasoning_content: m.reasoningContent }
            : {}),
        };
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
          reasoning_content?: string | null;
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

    const isSafeNonNegInt = (n: unknown): n is number =>
      typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
    const rawPrompt = json.usage?.prompt_tokens;
    const rawCompletion = json.usage?.completion_tokens;
    const rawCached = json.usage?.prompt_tokens_details?.cached_tokens;
    const validPrompt = isSafeNonNegInt(rawPrompt);
    const validCompletion = isSafeNonNegInt(rawCompletion);
    const validCached = rawCached === undefined || (isSafeNonNegInt(rawCached) && (!validPrompt || rawCached <= rawPrompt));
    const usageMissing = !json.usage || !validPrompt || !validCompletion || !validCached;
    const usage: TokenUsage = {
      inputTokens: validPrompt ? rawPrompt : 0,
      outputTokens: validCompletion ? rawCompletion : 0,
      cacheReadTokens: validCached && rawCached !== undefined ? rawCached : 0,
      ...(usageMissing ? { missing: true } : {}),
    };

    // Preserve abnormal upstream finish_reason FIRST—NEVER let presence of tool_calls
    // overwrite `length`, `content_filter`, or `error` into a normal `"tool_calls"` turn,
    // and treat `finish_reason === "tool_calls"` with an empty tool_calls array as `"error"`.
    const rawFinish = choice.finish_reason;
    const hasToolCalls = Boolean(toolCalls && toolCalls.length > 0);
    let finishReason: ModelResponse["finishReason"];
    if (rawFinish === "length") {
      finishReason = "length";
    } else if (rawFinish === "content_filter") {
      finishReason = "content_filter";
    } else if ((rawFinish === "tool_calls" || rawFinish === "stop") && hasToolCalls) {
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
        toolCalls: hasToolCalls ? toolCalls : undefined,
        ...(typeof choice.message.reasoning_content === "string"
          ? { reasoningContent: choice.message.reasoning_content }
          : {}),
      },
      finishReason,
      usage,
    };
  }
}
