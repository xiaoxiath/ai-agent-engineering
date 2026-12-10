/**
 * KV-Cache-Friendly Context Manager (Ch03).
 *
 * Key invariant from Anthropic & Manus context engineering:
 * Never inject volatile timestamps, random IDs, or reordered tool schemas into
 * the static prefix. Keep static instructions + sorted tool definitions at the
 * front, and push volatile turn-level metadata to the newest user/tool suffix.
 */

import { createHash } from "node:crypto";
import type { Message, ToolDefinition } from "../core/types.js";

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Heuristic token estimator that counts CJK characters conservatively (~1 token/char)
 * while estimating ASCII/Latin/code text at ~3.5 chars/token.
 * For billing-exact limits in production, use the model provider's token-count API.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjkChars = 0;
  let otherChars = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x3000 && cp <= 0x303f) ||
      (cp >= 0xff00 && cp <= 0xffef)
    ) {
      cjkChars++;
    } else {
      otherChars++;
    }
  }
  return cjkChars + Math.ceil(otherChars / 3.5);
}

export function estimateMessagesTokens(messages: readonly Message[]): number {
  let total = 0;
  for (const m of messages) {
    total += 6; // role & framing overhead
    total += estimateTokens(m.content);
    if (m.toolCalls) {
      total += estimateTokens(JSON.stringify(m.toolCalls));
    }
  }
  return total;
}

export interface StablePrefix {
  readonly systemPrompt: string;
  readonly tools: readonly ToolDefinition[];
  readonly prefixHash: string;
}

/**
 * Builds a deterministic, cache-stable prefix from static sections and tool schemas.
 * Any unexpected change in prefixHash across turns signals local content drift that
 * can invalidate provider prompt caches.
 */
export function buildStablePrefix(params: {
  readonly baseInstructions: string;
  readonly projectContract?: string; // e.g., AGENTS.md contents
  readonly skillIndexBlock?: string; // progressive-disclosure metadata only
  readonly tools: readonly ToolDefinition[];
}): StablePrefix {
  const sections = [params.baseInstructions.trim()];
  if (params.projectContract?.trim()) {
    sections.push(`# Repository Contract (AGENTS.md)\n${params.projectContract.trim()}`);
  }
  if (params.skillIndexBlock?.trim()) {
    sections.push(`# Available Skills (Metadata Only)\n${params.skillIndexBlock.trim()}`);
  }

  const systemPrompt = sections.join("\n\n---\n\n");
  const sortedTools = [...params.tools].sort((a, b) => compareCodePoint(a.name, b.name));

  const prefixHash = createHash("sha256")
    .update(systemPrompt)
    .update("\0")
    .update(JSON.stringify(sortedTools))
    .digest("hex")
    .slice(0, 16);

  return { systemPrompt, tools: sortedTools, prefixHash };
}

/**
 * Tracks local prefix drift across turns to detect accidental cache-busting mutations
 * (e.g., inserting `new Date().toISOString()` into the system prompt).
 * Actual cache hit rates should always be verified against provider usage telemetry.
 */
export class PrefixStabilityGuard {
  private lastHash: string | null = null;
  private invalidationCount = 0;

  record(prefixHash: string): { readonly cacheStable: boolean; readonly invalidations: number } {
    if (this.lastHash === null) {
      this.lastHash = prefixHash;
      return { cacheStable: true, invalidations: 0 };
    }
    if (this.lastHash !== prefixHash) {
      this.invalidationCount++;
      this.lastHash = prefixHash;
      return { cacheStable: false, invalidations: this.invalidationCount };
    }
    return { cacheStable: true, invalidations: this.invalidationCount };
  }
}
