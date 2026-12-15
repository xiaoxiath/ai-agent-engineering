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
  return BigInt(Math.round(usd * PICODOLLARS_PER_USD));
}

function tokenRatePicodollars(usdPerMillion: number, multiplier: number): bigint {
  // ($usdPerMillion / 1e6 tokens) * 1e12 picodollars/$ = usdPerMillion * 1e6 picodollars/token
  return BigInt(Math.round(usdPerMillion * multiplier * 1_000_000));
}

function finiteNonNeg(n: number | undefined): number {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
}

function optionalFiniteNonNeg(n: number | undefined): number | undefined {
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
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
  const baseInput = finiteNonNeg(raw.input_tokens);
  const outputTokens = finiteNonNeg(raw.output_tokens);
  const cacheRead = finiteNonNeg(raw.cache_read_input_tokens);
  let write5m = optionalFiniteNonNeg(raw.cache_creation?.ephemeral_5m_input_tokens);
  let write1h = optionalFiniteNonNeg(raw.cache_creation?.ephemeral_1h_input_tokens);
  const declaredTotal = optionalFiniteNonNeg(raw.cache_creation_input_tokens);
  if (declaredTotal !== undefined) {
    if (write5m !== undefined && write1h === undefined) {
      write1h = Math.max(0, declaredTotal - write5m);
    } else if (write1h !== undefined && write5m === undefined) {
      write5m = Math.max(0, declaredTotal - write1h);
    }
  }
  const cacheWrite = Math.max(declaredTotal ?? 0, (write5m ?? 0) + (write1h ?? 0));
  return {
    inputTokens: baseInput + cacheRead + cacheWrite,
    outputTokens,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    ...(write5m !== undefined ? { cacheWrite5mTokens: write5m } : {}),
    ...(write1h !== undefined ? { cacheWrite1hTokens: write1h } : {}),
  };
}

export class SessionCostTracker {
  private readonly pricing: ModelPricingPerMillion;
  private readonly maxBudgetUsd: number;
  private readonly maxBudgetPicodollars: bigint;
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
    if (!Number.isFinite(maxBudgetUsd) || maxBudgetUsd <= 0) {
      throw new RangeError(`maxBudgetUsd must be a finite positive number, got: ${maxBudgetUsd}`);
    }
    this.pricing = pricing;
    this.maxBudgetUsd = maxBudgetUsd;
    this.maxBudgetPicodollars = usdToPicodollars(maxBudgetUsd);
    this.sessionFilter = sessionFilter;
  }

  record(usage: TokenUsage): number {
    if (usage.missing) {
      this.unknownUsageTurns += 1;
      return 0;
    }

    const totalInput = Math.round(finiteNonNeg(usage.inputTokens));
    const outputTokens = Math.round(finiteNonNeg(usage.outputTokens));
    const readTokens = Math.round(finiteNonNeg(usage.cacheReadTokens));
    const declaredWrite = Math.round(finiteNonNeg(usage.cacheWriteTokens));

    const opt5m = optionalFiniteNonNeg(usage.cacheWrite5mTokens);
    const opt1h = optionalFiniteNonNeg(usage.cacheWrite1hTokens);
    let write5mTokens: number;
    let write1hTokens: number;
    if (opt5m !== undefined && opt1h !== undefined) {
      write5mTokens = Math.round(opt5m);
      write1hTokens = Math.round(opt1h);
    } else if (opt5m !== undefined) {
      write5mTokens = Math.round(opt5m);
      write1hTokens = Math.max(0, declaredWrite - write5mTokens);
    } else if (opt1h !== undefined) {
      write1hTokens = Math.round(opt1h);
      write5mTokens = Math.max(0, declaredWrite - write1hTokens);
    } else {
      write5mTokens = declaredWrite;
      write1hTokens = 0;
    }

    const totalWriteTokens = write5mTokens + write1hTokens;
    const uncached = Math.max(0, totalInput - readTokens - totalWriteTokens);

    const readMult = this.pricing.cacheReadMultiplier ?? 0.1;
    const write5mMult = this.pricing.cacheWriteMultiplier ?? 1.25;
    const write1hMult = this.pricing.cacheWrite1hMultiplier ?? 2.0;

    // Accumulate in exact integer picodollars (1e-12 USD) to eliminate IEEE-754 drift at budget boundaries.
    const turnPicodollars =
      BigInt(uncached) * tokenRatePicodollars(this.pricing.inputUsd, 1) +
      BigInt(readTokens) * tokenRatePicodollars(this.pricing.inputUsd, readMult) +
      BigInt(write5mTokens) * tokenRatePicodollars(this.pricing.inputUsd, write5mMult) +
      BigInt(write1hTokens) * tokenRatePicodollars(this.pricing.inputUsd, write1hMult) +
      BigInt(outputTokens) * tokenRatePicodollars(this.pricing.outputUsd, 1);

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
