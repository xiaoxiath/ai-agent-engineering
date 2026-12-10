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

/** Conservative char-to-token estimator (~3.5 chars/token across mixed EN/ZH/code). */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3.5);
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
 * Any unexpected change in prefixHash across turns signals a KV Cache bust bug.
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
  const sortedTools = [...params.tools].sort((a, b) => a.name.localeCompare(b.name));

  const prefixHash = createHash("sha256")
    .update(systemPrompt)
    .update("\0")
    .update(JSON.stringify(sortedTools))
    .digest("hex")
    .slice(0, 16);

  return { systemPrompt, tools: sortedTools, prefixHash };
}

/**
 * Tracks prefix stability across turns to detect accidental prompt-cache invalidation
 * (e.g., someone inserting `new Date().toISOString()` into the system prompt).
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
