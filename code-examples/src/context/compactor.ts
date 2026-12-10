/**
 * Two-Tier Context Compactor (Ch03).
 *
 * Tier 1 — Reversible Micro-Compaction:
 *   Prunes verbose old tool outputs beyond a recency window while preserving
 *   tool names, errors, and offloaded disk references (if any). Cheap & lossless
 *   when raw logs live on disk.
 *
 * Tier 2 — Structured Handoff Summary:
 *   When context still exceeds the target token budget, condenses older turns
 *   into a structured state snapshot (goal, decisions, modified files, open issues)
 *   and retains the most recent tail verbatim.
 */

import type { Message } from "../core/types.js";
import { estimateMessagesTokens } from "./context-manager.js";

export interface CompactionOptions {
  /** Trigger compaction when estimated tokens exceed this threshold. */
  readonly maxContextTokens: number;
  /** Number of recent messages kept completely untouched. */
  readonly keepRecentMessages?: number;
  /** Max chars kept for pruned historical tool outputs in Tier 1. */
  readonly prunedToolPreviewChars?: number;
}

export interface CompactionOutcome {
  readonly compacted: boolean;
  readonly strategy: "none" | "tier1_tool_pruning" | "tier2_structured_summary";
  readonly beforeTokens: number;
  readonly afterTokens: number;
  readonly messages: readonly Message[];
}

export function compactContext(
  messages: readonly Message[],
  options: CompactionOptions
): CompactionOutcome {
  const beforeTokens = estimateMessagesTokens(messages);
  if (beforeTokens <= options.maxContextTokens) {
    return {
      compacted: false,
      strategy: "none",
      beforeTokens,
      afterTokens: beforeTokens,
      messages,
    };
  }

  const keepRecent = options.keepRecentMessages ?? 6;
  const previewChars = options.prunedToolPreviewChars ?? 160;
  const splitIndex = Math.max(1, messages.length - keepRecent);

  // Tier 1: Prune verbose historical tool outputs outside the recent tail
  const tier1 = messages.map((msg, idx): Message => {
    if (idx < splitIndex && msg.role === "tool" && msg.content.length > previewChars * 2) {
      const head = msg.content.slice(0, previewChars).replace(/\s+/g, " ");
      return {
        ...msg,
        content: `[COMPACTED_TOOL_OUTPUT tool=${msg.toolName ?? "unknown"} origChars=${msg.content.length}] ${head}...`,
      };
    }
    return msg;
  });

  const afterTier1 = estimateMessagesTokens(tier1);
  if (afterTier1 <= options.maxContextTokens) {
    return {
      compacted: true,
      strategy: "tier1_tool_pruning",
      beforeTokens,
      afterTokens: afterTier1,
      messages: tier1,
    };
  }

  // Tier 2: Collapse older turns into a structured deterministic handoff block
  const head = tier1.slice(0, splitIndex);
  const tail = tier1.slice(splitIndex);

  const userGoals = head
    .filter((m) => m.role === "user")
    .map((m) => `- ${m.content.slice(0, 140).replace(/\s+/g, " ")}`);

  const toolTrace = head
    .filter((m) => m.role === "tool")
    .map(
      (m) =>
        `- ${m.toolName ?? "tool"} (${m.isError ? "ERROR" : "OK"}): ${m.content
          .slice(0, 100)
          .replace(/\s+/g, " ")}`
    );

  const summaryBlock = [
    "[STRUCTURED_CONTEXT_HANDOFF]",
    `Collapsed ${head.length} earlier messages to stay within ${options.maxContextTokens} token budget.`,
    "User Objectives:",
    ...(userGoals.length > 0 ? userGoals : ["- (see recent messages)"]),
    "Completed Tool Actions:",
    ...(toolTrace.length > 0 ? toolTrace.slice(-12) : ["- none"]),
  ].join("\n");

  const tier2: Message[] = [
    {
      role: "user",
      content: summaryBlock,
      provenance: "system",
    },
    ...tail,
  ];

  return {
    compacted: true,
    strategy: "tier2_structured_summary",
    beforeTokens,
    afterTokens: estimateMessagesTokens(tier2),
    messages: tier2,
  };
}
