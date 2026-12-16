/**
 * Prompt-Cache-Aware Cost Ledger & Post-Turn Session Budget Guard (Ch11).
 *
 * Models verified Anthropic Prompt Caching multipliers (platform.claude.com):
 * - Uncached base input: 1.0x
 * - Cache read hit:      0.1x (90% discount)
 * - Cache write (5m TTL): 1.25x
 * - Cache write (1h TTL): 2.0x
 *
 * IMPORTANT NORMALIZATION CONTRACT:
 * `TokenUsage.inputTokens` MUST be TOTAL input tokens (uncached + cacheRead + cacheWrite).
 * Use `normalizeAnthropicUsage()` when converting Anthropic's native response fields
 * (where `input_tokens` excludes cache reads and cache writes).
 */

import type { EventBus } from "../core/events.js";
import type { HarnessHooks } from "../core/hooks.js";
import type { TokenUsage } from "../core/types.js";

export interface ModelPricingPerMillion {
  readonly inputUsd: number;
  readonly outputUsd: number;
  readonly cacheReadMultiplier?: number; // default 0.1
  readonly cacheWriteMultiplier?: number; // default 1.25 (5m TTL)
  readonly cacheWrite1hMultiplier?: number; // default 2.0 (1h TTL)
}

export interface CostSummary {
  readonly totalCostUsd: number;
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly cacheHitRatio: number;
  readonly unknownUsageTurns: number;
}

const PICODOLLARS_PER_USD = 1_000_000_000_000;

function usdToPicodollars(usd: number): bigint {
  const scaled = Math.round(usd * PICODOLLARS_PER_USD);
  if (!Number.isSafeInteger(scaled) || scaled < 0) {
    throw new RangeError(`USD amount out of exact picodollar range: ${usd}`);
  }
  return BigInt(scaled);
}

function tokenRatePicodollars(usdPerMillion: number, multiplier: number): bigint {
  // ($usdPerMillion / 1e6 tokens) * 1e12 picodollars/$ = usdPerMillion * 1e6 picodollars/token
  const scaled = Math.round(usdPerMillion * multiplier * 1_000_000);
  if (!Number.isSafeInteger(scaled) || scaled < 0) {
    throw new RangeError(
      `Pricing rate out of exact picodollar range: usdPerMillion=${usdPerMillion}, multiplier=${multiplier}`
    );
  }
  return BigInt(scaled);
}

function isSafeNonNegInt(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

/** Converts Anthropic's native usage fields into the normalized `TokenUsage` contract. */
export function normalizeAnthropicUsage(raw: {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_read_input_tokens?: number;
  readonly cache_creation_input_tokens?: number;
  readonly cache_creation?: {
    readonly ephemeral_5m_input_tokens?: number;
    readonly ephemeral_1h_input_tokens?: number;
  };
}): TokenUsage {
  if (!isSafeNonNegInt(raw.input_tokens) || !isSafeNonNegInt(raw.output_tokens)) {
    return { inputTokens: 0, outputTokens: 0, missing: true };
  }
  if (raw.cache_read_input_tokens !== undefined && !isSafeNonNegInt(raw.cache_read_input_tokens)) {
    return { inputTokens: 0, outputTokens: 0, missing: true };
  }
  if (
    raw.cache_creation_input_tokens !== undefined &&
    !isSafeNonNegInt(raw.cache_creation_input_tokens)
  ) {
    return { inputTokens: 0, outputTokens: 0, missing: true };
  }
  const raw5m = raw.cache_creation?.ephemeral_5m_input_tokens;
  const raw1h = raw.cache_creation?.ephemeral_1h_input_tokens;
  if (raw5m !== undefined && !isSafeNonNegInt(raw5m)) {
    return { inputTokens: 0, outputTokens: 0, missing: true };
  }
  if (raw1h !== undefined && !isSafeNonNegInt(raw1h)) {
    return { inputTokens: 0, outputTokens: 0, missing: true };
  }

  const baseInput = raw.input_tokens;
  const outputTokens = raw.output_tokens;
  const cacheRead = raw.cache_read_input_tokens ?? 0;
  let write5m = raw5m;
  let write1h = raw1h;
  const declaredTotal = raw.cache_creation_input_tokens;

  if (declaredTotal !== undefined) {
    if (write5m !== undefined && write1h !== undefined) {
      // Conflicting TTL split vs declared total -> fail-closed metering anomaly
      if (write5m + write1h !== declaredTotal) {
        return { inputTokens: 0, outputTokens: 0, missing: true };
      }
    } else if (write5m !== undefined) {
      if (write5m > declaredTotal) {
        return { inputTokens: 0, outputTokens: 0, missing: true };
      }
      write1h = declaredTotal - write5m;
    } else if (write1h !== undefined) {
      if (write1h > declaredTotal) {
        return { inputTokens: 0, outputTokens: 0, missing: true };
      }
      write5m = declaredTotal - write1h;
    }
  }

  const cacheWrite = declaredTotal ?? (write5m ?? 0) + (write1h ?? 0);
  const totalInput = baseInput + cacheRead + cacheWrite;
  if (!Number.isSafeInteger(totalInput)) {
    return { inputTokens: 0, outputTokens: 0, missing: true };
  }

  return {
    inputTokens: totalInput,
    outputTokens,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    ...(write5m !== undefined ? { cacheWrite5mTokens: write5m } : {}),
    ...(write1h !== undefined ? { cacheWrite1hTokens: write1h } : {}),
  };
}

export class SessionCostTracker {
  private readonly maxBudgetUsd: number;
  private readonly maxBudgetPicodollars: bigint;
  private readonly inputRatePico: bigint;
  private readonly outputRatePico: bigint;
  private readonly cacheReadRatePico: bigint;
  private readonly cacheWrite5mRatePico: bigint;
  private readonly cacheWrite1hRatePico: bigint;
  private readonly sessionFilter?: string;
  private uncachedInput = 0;
  private cacheRead = 0;
  private cacheWrite = 0;
  private output = 0;
  private totalCostPicodollars = 0n;
  private unknownUsageTurns = 0;

  constructor(pricing: ModelPricingPerMillion, maxBudgetUsd: number, sessionFilter?: string) {
    if (!Number.isFinite(pricing.inputUsd) || pricing.inputUsd < 0) {
      throw new RangeError(`Invalid pricing.inputUsd: ${pricing.inputUsd}`);
    }
    if (!Number.isFinite(pricing.outputUsd) || pricing.outputUsd < 0) {
      throw new RangeError(`Invalid pricing.outputUsd: ${pricing.outputUsd}`);
    }
    const readMult = pricing.cacheReadMultiplier ?? 0.1;
    const write5mMult = pricing.cacheWriteMultiplier ?? 1.25;
    const write1hMult = pricing.cacheWrite1hMultiplier ?? 2.0;
    for (const [label, val] of [
      ["cacheReadMultiplier", readMult],
      ["cacheWriteMultiplier", write5mMult],
      ["cacheWrite1hMultiplier", write1hMult],
    ] as const) {
      if (!Number.isFinite(val) || val < 0) {
        throw new RangeError(`Invalid pricing.${label}: ${val}`);
      }
    }
    if (!Number.isFinite(maxBudgetUsd) || maxBudgetUsd <= 0) {
      throw new RangeError(`maxBudgetUsd must be a finite positive number, got: ${maxBudgetUsd}`);
    }
    this.maxBudgetUsd = maxBudgetUsd;
    this.maxBudgetPicodollars = usdToPicodollars(maxBudgetUsd);
    this.inputRatePico = tokenRatePicodollars(pricing.inputUsd, 1);
    this.outputRatePico = tokenRatePicodollars(pricing.outputUsd, 1);
    this.cacheReadRatePico = tokenRatePicodollars(pricing.inputUsd, readMult);
    this.cacheWrite5mRatePico = tokenRatePicodollars(pricing.inputUsd, write5mMult);
    this.cacheWrite1hRatePico = tokenRatePicodollars(pricing.inputUsd, write1hMult);
    this.sessionFilter = sessionFilter;
  }

  record(usage: TokenUsage): number {
    if (usage.missing) {
      this.unknownUsageTurns += 1;
      return 0;
    }

    if (
      !isSafeNonNegInt(usage.inputTokens) ||
      !isSafeNonNegInt(usage.outputTokens) ||
      (usage.cacheReadTokens !== undefined && !isSafeNonNegInt(usage.cacheReadTokens)) ||
      (usage.cacheWriteTokens !== undefined && !isSafeNonNegInt(usage.cacheWriteTokens)) ||
      (usage.cacheWrite5mTokens !== undefined && !isSafeNonNegInt(usage.cacheWrite5mTokens)) ||
      (usage.cacheWrite1hTokens !== undefined && !isSafeNonNegInt(usage.cacheWrite1hTokens))
    ) {
      this.unknownUsageTurns += 1;
      return 0;
    }

    const totalInput = usage.inputTokens;
    const outputTokens = usage.outputTokens;
    const readTokens = usage.cacheReadTokens ?? 0;
    const declaredWrite = usage.cacheWriteTokens;
    const opt5m = usage.cacheWrite5mTokens;
    const opt1h = usage.cacheWrite1hTokens;

    let write5mTokens: number;
    let write1hTokens: number;
    if (opt5m !== undefined && opt1h !== undefined) {
      if (declaredWrite !== undefined && opt5m + opt1h !== declaredWrite) {
        this.unknownUsageTurns += 1;
        return 0;
      }
      write5mTokens = opt5m;
      write1hTokens = opt1h;
    } else if (opt5m !== undefined) {
      if (declaredWrite !== undefined && opt5m > declaredWrite) {
        this.unknownUsageTurns += 1;
        return 0;
      }
      write5mTokens = opt5m;
      write1hTokens = declaredWrite !== undefined ? declaredWrite - write5mTokens : 0;
    } else if (opt1h !== undefined) {
      if (declaredWrite !== undefined && opt1h > declaredWrite) {
        this.unknownUsageTurns += 1;
        return 0;
      }
      write1hTokens = opt1h;
      write5mTokens = declaredWrite !== undefined ? declaredWrite - write1hTokens : 0;
    } else {
      write5mTokens = declaredWrite ?? 0;
      write1hTokens = 0;
    }

    const totalWriteTokens = write5mTokens + write1hTokens;
    if (readTokens + totalWriteTokens > totalInput) {
      this.unknownUsageTurns += 1;
      return 0;
    }
    const uncached = totalInput - readTokens - totalWriteTokens;

    // Accumulate in exact integer picodollars (1e-12 USD) to eliminate drift within supported pricing precision.
    const turnPicodollars =
      BigInt(uncached) * this.inputRatePico +
      BigInt(readTokens) * this.cacheReadRatePico +
      BigInt(write5mTokens) * this.cacheWrite5mRatePico +
      BigInt(write1hTokens) * this.cacheWrite1hRatePico +
      BigInt(outputTokens) * this.outputRatePico;

    this.uncachedInput += uncached;
    this.cacheRead += readTokens;
    this.cacheWrite += totalWriteTokens;
    this.output += outputTokens;
    this.totalCostPicodollars += turnPicodollars;
    return Number(turnPicodollars) / PICODOLLARS_PER_USD;
  }

  attach(bus: EventBus): () => void {
    return bus.subscribe((event) => {
      if (event.type === "model_responded") {
        if (this.sessionFilter && event.sessionId !== this.sessionFilter) return;
        this.record(event.usage);
      }
    });
  }

  /**
   * Post-turn budget guard hook: stops the loop before issuing a NEW turn once cumulative
   * settled spend reaches `maxBudgetUsd`, OR fail-closes if upstream omitted usage telemetry.
   */
  asBudgetGuardHook(): HarnessHooks {
    return {
      beforeModelCall: () => {
        if (this.unknownUsageTurns > 0) {
          return {
            stopReason: "budget_exceeded",
            abortReason: `Upstream omitted usage telemetry on ${this.unknownUsageTurns} turn(s); halting fail-closed under active budget cap $${this.maxBudgetUsd.toFixed(4)}`,
          };
        }
        if (this.totalCostPicodollars >= this.maxBudgetPicodollars) {
          const settledUsd = Number(this.totalCostPicodollars) / PICODOLLARS_PER_USD;
          return {
            stopReason: "budget_exceeded",
            abortReason: `Session cost $${settledUsd.toFixed(4)} reached budget cap $${this.maxBudgetUsd.toFixed(4)}`,
          };
        }
        return {};
      },
    };
  }

  summary(): CostSummary {
    const totalIn = this.uncachedInput + this.cacheRead + this.cacheWrite;
    return {
      totalCostUsd: Number((Number(this.totalCostPicodollars) / PICODOLLARS_PER_USD).toFixed(6)),
      uncachedInputTokens: this.uncachedInput,
      cacheReadTokens: this.cacheRead,
      cacheWriteTokens: this.cacheWrite,
      outputTokens: this.output,
      cacheHitRatio: totalIn > 0 ? this.cacheRead / totalIn : 0,
      unknownUsageTurns: this.unknownUsageTurns,
    };
  }
}

export const DEFAULT_REFERENCE_PRICING: ModelPricingPerMillion = {
  inputUsd: 0.15,
  outputUsd: 0.6,
  cacheReadMultiplier: 0.5,
};

export function parseStrictPositiveNumber(raw: string, label: string): number {
  const trimmed = raw.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
    throw new RangeError(`Invalid ${label} "${raw}": expected a finite positive decimal number (e.g., 0.25)`);
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`Invalid ${label} "${raw}": must be > 0`);
  }
  return value;
}

export function parseStrictNonNegNumber(raw: string, label: string): number {
  const trimmed = raw.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
    throw new RangeError(`Invalid ${label} "${raw}": expected a finite non-negative decimal number`);
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`Invalid ${label} "${raw}": must be >= 0`);
  }
  return value;
}

export function resolvePricingFromEnv(env: NodeJS.ProcessEnv): {
  readonly pricing: ModelPricingPerMillion;
  readonly customPricingSet: boolean;
} {
  const hasInput = env.OPENAI_INPUT_USD_PER_M !== undefined && env.OPENAI_INPUT_USD_PER_M.trim() !== "";
  const hasOutput = env.OPENAI_OUTPUT_USD_PER_M !== undefined && env.OPENAI_OUTPUT_USD_PER_M.trim() !== "";
  const hasCache = env.OPENAI_CACHE_READ_MULT !== undefined && env.OPENAI_CACHE_READ_MULT.trim() !== "";
  const inputUsd = hasInput
    ? parseStrictNonNegNumber(env.OPENAI_INPUT_USD_PER_M!, "OPENAI_INPUT_USD_PER_M")
    : DEFAULT_REFERENCE_PRICING.inputUsd;
  const outputUsd = hasOutput
    ? parseStrictNonNegNumber(env.OPENAI_OUTPUT_USD_PER_M!, "OPENAI_OUTPUT_USD_PER_M")
    : DEFAULT_REFERENCE_PRICING.outputUsd;
  const cacheReadMultiplier = hasCache
    ? parseStrictNonNegNumber(env.OPENAI_CACHE_READ_MULT!, "OPENAI_CACHE_READ_MULT")
    : (DEFAULT_REFERENCE_PRICING.cacheReadMultiplier ?? 0.5);
  return {
    pricing: { inputUsd, outputUsd, cacheReadMultiplier },
    customPricingSet: hasInput || hasOutput || hasCache,
  };
}
