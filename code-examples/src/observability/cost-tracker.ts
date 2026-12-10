/**
 * Prompt-Cache-Aware Cost Ledger & Hard Session Budget Guard (Ch11).
 *
 * Models verified Anthropic Prompt Caching multipliers (platform.claude.com):
 * - Uncached base input: 1.0x
 * - Cache read hit:      0.1x (90% discount)
 * - Cache write (5m TTL): 1.25x
 * - Cache write (1h TTL): 2.0x
 */

import type { EventBus } from "../core/events.js";
import type { HarnessHooks } from "../core/hooks.js";
import type { TokenUsage } from "../core/types.js";

export interface ModelPricingPerMillion {
  readonly inputUsd: number;
  readonly outputUsd: number;
  readonly cacheReadMultiplier?: number; // default 0.1
  readonly cacheWriteMultiplier?: number; // default 1.25 (5m TTL)
}

export interface CostSummary {
  readonly totalCostUsd: number;
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly cacheHitRatio: number;
}

export class SessionCostTracker {
  private readonly pricing: ModelPricingPerMillion;
  private readonly maxBudgetUsd: number;
  private uncachedInput = 0;
  private cacheRead = 0;
  private cacheWrite = 0;
  private output = 0;
  private totalCostUsd = 0;

  constructor(pricing: ModelPricingPerMillion, maxBudgetUsd: number) {
    this.pricing = pricing;
    this.maxBudgetUsd = maxBudgetUsd;
  }

  record(usage: TokenUsage): number {
    const readTokens = usage.cacheReadTokens ?? 0;
    const writeTokens = usage.cacheWriteTokens ?? 0;
    const uncached = Math.max(0, usage.inputTokens - readTokens - writeTokens);

    const readMult = this.pricing.cacheReadMultiplier ?? 0.1;
    const writeMult = this.pricing.cacheWriteMultiplier ?? 1.25;

    const turnCost =
      (uncached / 1_000_000) * this.pricing.inputUsd +
      (readTokens / 1_000_000) * this.pricing.inputUsd * readMult +
      (writeTokens / 1_000_000) * this.pricing.inputUsd * writeMult +
      (usage.outputTokens / 1_000_000) * this.pricing.outputUsd;

    this.uncachedInput += uncached;
    this.cacheRead += readTokens;
    this.cacheWrite += writeTokens;
    this.output += usage.outputTokens;
    this.totalCostUsd += turnCost;
    return turnCost;
  }

  attach(bus: EventBus): () => void {
    return bus.subscribe((event) => {
      if (event.type === "model_responded") {
        this.record(event.usage);
      }
    });
  }

  /** Harness hook that hard-stops the loop before issuing a turn over budget. */
  asBudgetGuardHook(): HarnessHooks {
    return {
      beforeModelCall: () => {
        if (this.totalCostUsd >= this.maxBudgetUsd) {
          return {
            abortReason: `Session cost $${this.totalCostUsd.toFixed(4)} reached hard budget cap $${this.maxBudgetUsd.toFixed(4)}`,
          };
        }
        return {};
      },
    };
  }

  summary(): CostSummary {
    const totalIn = this.uncachedInput + this.cacheRead + this.cacheWrite;
    return {
      totalCostUsd: Number(this.totalCostUsd.toFixed(6)),
      uncachedInputTokens: this.uncachedInput,
      cacheReadTokens: this.cacheRead,
      cacheWriteTokens: this.cacheWrite,
      outputTokens: this.output,
      cacheHitRatio: totalIn > 0 ? this.cacheRead / totalIn : 0,
    };
  }
}
