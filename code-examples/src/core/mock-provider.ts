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

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.recordedRequests.push(request);
    const turn = this.turns[this.cursor];
    if (!turn) {
      throw new Error(
        `ScriptedModelProvider exhausted at turn ${this.cursor} (configured ${this.turns.length} turns)`
      );
    }
    const idx = this.cursor++;
    return typeof turn === "function" ? await turn(request, idx) : turn;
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
      temperature: request.temperature ?? 0,
      max_tokens: request.maxTokens,
    };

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
      throw new Error(`Model API error ${res.status}: ${text.slice(0, 400)}`);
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

    const toolCalls = choice.message.tool_calls?.map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      arguments: JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>,
    }));

    const usage: TokenUsage = {
      inputTokens: json.usage?.prompt_tokens ?? 0,
      outputTokens: json.usage?.completion_tokens ?? 0,
      cacheReadTokens: json.usage?.prompt_tokens_details?.cached_tokens ?? 0,
    };

    return {
      message: {
        role: "assistant",
        content: choice.message.content ?? "",
        toolCalls: toolCalls && toolCalls.length > 0 ? toolCalls : undefined,
      },
      finishReason: toolCalls && toolCalls.length > 0 ? "tool_calls" : "stop",
      usage,
    };
  }
}
