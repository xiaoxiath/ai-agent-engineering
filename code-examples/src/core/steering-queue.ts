/**
 * Mid-Run Steering / Follow-Up Dual Queue & Model Error Classifier (Ch02 / Ch12).
 *
 * Mirrors the production dual-queue semantics of Pi (`packages/agent/src/agent.ts`):
 * - `steering`: interrupts natural turn completion and injects AFTER a completed tool
 *   batch (never splitting an `assistant(toolCalls)` from its paired `tool` results).
 * - `followUp`: queued work consumed ONLY when the agent would otherwise finish cleanly.
 * - Both queues support `"one-at-a-time"` (default) and `"all"` delivery modes.
 */

import type { Message } from "./types.js";

export type QueueDeliveryMode = "one-at-a-time" | "all";

export interface SteeringQueueOptions {
  readonly steeringMode?: QueueDeliveryMode;
  readonly followUpMode?: QueueDeliveryMode;
}

export class SteeringQueue {
  private readonly steering: Message[] = [];
  private readonly followUps: Message[] = [];
  private readonly steeringMode: QueueDeliveryMode;
  private readonly followUpMode: QueueDeliveryMode;

  constructor(options: SteeringQueueOptions = {}) {
    this.steeringMode = options.steeringMode ?? "one-at-a-time";
    this.followUpMode = options.followUpMode ?? "one-at-a-time";
  }

  /** Enqueue a mid-run course correction delivered at the next safe turn boundary. */
  steer(content: string | Message): void {
    this.steering.push(this.normalize(content));
  }

  /** Enqueue a follow-up instruction delivered only once the agent would naturally stop. */
  followUp(content: string | Message): void {
    this.followUps.push(this.normalize(content));
  }

  drainSteering(): readonly Message[] {
    return this.drain(this.steering, this.steeringMode);
  }

  drainFollowUp(): readonly Message[] {
    return this.drain(this.followUps, this.followUpMode);
  }

  peek(): { readonly steering: readonly Message[]; readonly followUp: readonly Message[] } {
    return { steering: [...this.steering], followUp: [...this.followUps] };
  }

  private normalize(content: string | Message): Message {
    if (typeof content === "string") {
      return { role: "user", content, provenance: "trusted_user" };
    }
    if (content.role !== "user" && content.role !== "system") {
      throw new Error(
        `SteeringQueue only accepts "user" or "system" messages (received role="${content.role}"); injecting orphaned tool/assistant turns breaks protocol pairing.`
      );
    }
    return content;
  }

  private drain(queue: Message[], mode: QueueDeliveryMode): readonly Message[] {
    if (queue.length === 0) return [];
    if (mode === "all") {
      return queue.splice(0, queue.length);
    }
    return [queue.shift()!];
  }
}

export type ModelErrorCategory =
  | "context_overflow"
  | "payload_too_large"
  | "rate_limit_retryable"
  | "spend_limit_exhausted"
  | "provider_overloaded"
  | "auth_or_model_invalid"
  | "invalid_request"
  | "unknown_transient";

export interface ClassifiedModelError {
  readonly category: ModelErrorCategory;
  readonly retryable: boolean;
  readonly triggerCompaction: boolean;
  readonly cooldownKey: boolean;
  readonly retryAfterMs?: number;
}

/**
 * Classifies Layer-1.5 infrastructure errors across Anthropic, OpenAI, Bedrock, and Gemini.
 * Explicitly prevents misclassifying rate-limit messages such as AWS Bedrock's
 * `"Too many tokens, please wait before trying again"` as a context-window overflow.
 */
export function classifyModelError(input: {
  readonly status?: number;
  readonly code?: string;
  readonly message: string;
  readonly retryAfterHeader?: string | null;
}): ClassifiedModelError {
  const msg = input.message.toLowerCase();
  const code = (input.code ?? "").toLowerCase();
  const status = input.status;

  let retryAfterMs: number | undefined;
  if (input.retryAfterHeader) {
    const trimmed = input.retryAfterHeader.trim();
    const secs = Number(trimmed);
    if (trimmed.length > 0 && Number.isFinite(secs) && secs >= 0) {
      retryAfterMs = Math.round(secs * 1000);
    } else {
      const parsedDate = Date.parse(trimmed);
      if (Number.isFinite(parsedDate)) {
        retryAfterMs = Math.max(0, parsedDate - Date.now());
      }
    }
  }

  // 1. Explicit HTTP 413 payload byte ceiling takes precedence over fuzzy body wording:
  //    distinct from rate-limit 429, spend-limit, and model token-window overflow.
  if (status === 413) {
    return {
      category: "payload_too_large",
      retryable: false,
      triggerCompaction: false,
      cooldownKey: false,
    };
  }

  // 2. Spend-limit / quota exhaustion (HTTP 400 or 429 depending on provider/tier, typically no
  // retry-after) MUST stop retrying immediately rather than looping in SDK exponential backoff.
  if (
    code.includes("enforced_spend_limit") ||
    code.includes("insufficient_quota") ||
    msg.includes("enforced_spend_limit_reached") ||
    msg.includes("spend limit reached") ||
    msg.includes("credit balance is too low") ||
    msg.includes("insufficient_quota")
  ) {
    return {
      category: "spend_limit_exhausted",
      retryable: false,
      triggerCompaction: false,
      cooldownKey: true,
    };
  }

  // 3. Negative exclusion: rate-limit wording mentioning "tokens" is NOT context overflow.
  const isRateLimitWording =
    status === 429 ||
    code.includes("rate_limit") ||
    msg.includes("rate limit") ||
    msg.includes("too many requests") ||
    msg.includes("too many tokens, please wait");
  if (isRateLimitWording) {
    return {
      category: "rate_limit_retryable",
      retryable: true,
      triggerCompaction: false,
      cooldownKey: true,
      retryAfterMs,
    };
  }

  // 4. Proxy/gateway payload byte ceiling signaled via error code or message (e.g. HTTP 400).
  const isPayloadTooLarge =
    code.includes("payload_too_large") ||
    code.includes("request_too_large") ||
    msg.includes("payload_too_large") ||
    msg.includes("payload too large") ||
    msg.includes("request entity too large") ||
    msg.includes("request body exceeded") ||
    msg.includes("request_too_large");
  if (isPayloadTooLarge) {
    return {
      category: "payload_too_large",
      retryable: false,
      triggerCompaction: false,
      cooldownKey: false,
    };
  }

  // 5. Context token-window overflow across major providers -> compact ONCE and retry.
  const isOverflow =
    code.includes("context_length_exceeded") ||
    msg.includes("prompt is too long") ||
    msg.includes("maximum context length") ||
    msg.includes("exceeds the maximum number of tokens") ||
    msg.includes("input is too long for requested model");
  if (isOverflow) {
    return {
      category: "context_overflow",
      retryable: true,
      triggerCompaction: true,
      cooldownKey: false,
    };
  }

  // 4. Provider-wide overload (Anthropic 529 / 503).
  if (status === 529 || status === 503 || code.includes("overloaded") || msg.includes("overloaded")) {
    return {
      category: "provider_overloaded",
      retryable: true,
      triggerCompaction: false,
      cooldownKey: false,
      retryAfterMs,
    };
  }

  // 5. Auth / permission / unknown model -> disable key/deployment, never retry on same key.
  if (status === 401 || status === 403 || status === 404) {
    return {
      category: "auth_or_model_invalid",
      retryable: false,
      triggerCompaction: false,
      cooldownKey: true,
    };
  }

  // 6. Client 400 / invalid request (including broken thinking signature / thought_signature).
  if (status === 400 || status === 422) {
    return {
      category: "invalid_request",
      retryable: false,
      triggerCompaction: false,
      cooldownKey: false,
    };
  }

  return {
    category: "unknown_transient",
    retryable: status === undefined || status >= 500,
    triggerCompaction: false,
    cooldownKey: false,
    retryAfterMs,
  };
}
