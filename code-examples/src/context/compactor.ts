/**
 * Two-Tier Context Compactor with Hysteresis, Turn-Boundary Alignment & Taint Preservation (Ch03).
 *
 * Tier 1 — Tool-Output Pruning:
 *   Prunes verbose old tool outputs outside the kept tail while preserving tool names,
 *   error status, and offloaded disk pointers (reversible when offloaded; lossy otherwise).
 *
 * Tier 2 — Structured Handoff Summary:
 *   When Tier 1 still exceeds `targetTokens` (low-water mark), collapses older turns
 *   at a valid turn boundary (never severing an assistant tool-call message from its
 *   tool results) AND carries forward monotonic provenance/tool taint so Ch09 security
 *   policies are never laundered by compaction.
 */

import type { Message } from "../core/types.js";
import { estimateMessagesTokens } from "./context-manager.js";

export interface CompactionOptions {
  /** High-water mark: trigger compaction only when estimated tokens exceed this limit. */
  readonly maxContextTokens: number;
  /** Low-water mark hysteresis target (default: 70% of maxContextTokens). */
  readonly targetTokens?: number;
  /** Number of recent messages to preserve verbatim (snapped to a safe turn boundary). */
  readonly keepRecentMessages?: number;
  /** Max chars kept for pruned historical tool outputs in Tier 1. */
  readonly prunedToolPreviewChars?: number;
}

export interface CompactionOutcome {
  readonly compacted: boolean;
  readonly overBudget: boolean;
  readonly strategy: "none" | "tier1_tool_pruning" | "tier2_structured_summary";
  readonly beforeTokens: number;
  readonly afterTokens: number;
  readonly messages: readonly Message[];
}

/**
 * Finds a split index that never starts the kept tail on an orphan `role: "tool"`
 * message, preserving provider-required assistant(toolCalls) -> tool pairing.
 */
function alignSplitIndex(messages: readonly Message[], desiredSplit: number): number {
  let idx = Math.max(0, Math.min(desiredSplit, messages.length));
  while (idx > 0 && messages[idx]?.role === "tool") {
    idx--;
  }
  return idx;
}

export function compactContext(
  messages: readonly Message[],
  options: CompactionOptions
): CompactionOutcome {
  const beforeTokens = estimateMessagesTokens(messages);
  if (beforeTokens <= options.maxContextTokens) {
    return {
      compacted: false,
      overBudget: false,
      strategy: "none",
      beforeTokens,
      afterTokens: beforeTokens,
      messages,
    };
  }

  const targetTokens = options.targetTokens ?? Math.floor(options.maxContextTokens * 0.7);
  const keepRecent = options.keepRecentMessages ?? 6;
  const previewChars = options.prunedToolPreviewChars ?? 160;
  const splitIndex = alignSplitIndex(messages, messages.length - keepRecent);

  // Tier 1: Prune verbose historical tool outputs outside the recent tail
  const tier1 = messages.map((msg, idx): Message => {
    if (idx < splitIndex && msg.role === "tool" && msg.content.length > previewChars * 2) {
      const head = msg.content.slice(0, previewChars).replace(/\s+/g, " ");
      const refTag = msg.offloadedPath ? ` offloaded=${msg.offloadedPath}` : " lossy=true";
      return {
        ...msg,
        content: `[COMPACTED_TOOL_OUTPUT tool=${msg.toolName ?? "unknown"} origChars=${msg.content.length}${refTag}] ${head}...`,
      };
    }
    return msg;
  });

  const afterTier1 = estimateMessagesTokens(tier1);
  if (afterTier1 <= targetTokens) {
    return {
      compacted: true,
      overBudget: afterTier1 > options.maxContextTokens,
      strategy: "tier1_tool_pruning",
      beforeTokens,
      afterTokens: afterTier1,
      messages: tier1,
    };
  }

  // Tier 2: Collapse older turns into a structured handoff block while preserving taint provenance
  if (splitIndex <= 0) {
    // Even index 0 belongs to the preserved recent tool call group; cannot summarize without orphaning it.
    return {
      compacted: false,
      overBudget: afterTier1 > options.maxContextTokens,
      strategy: "none",
      beforeTokens,
      afterTokens: afterTier1,
      messages: tier1,
    };
  }
  const head = tier1.slice(0, splitIndex);
  const tail = tier1.slice(splitIndex);

  const hasUntrusted = head.some((m) => m.provenance === "untrusted_external");
  const inheritedPrivate = head.some((m) => m.taintedPrivateData === true);
  const absorbedTools = new Set<string>();
  const objectives: string[] = [];
  const recentFailures: string[] = [];
  const offloadedPointers = new Set<string>();
  const completedActions: string[] = [];

  for (const m of head) {
    if (m.role === "tool" && m.toolName) absorbedTools.add(m.toolName);
    for (const prevTool of m.compactedToolNames ?? []) absorbedTools.add(prevTool);

    // Merge prior Tier-2 structured handoffs cleanly instead of truncating them as ordinary user text!
    if (m.compactionSummary) {
      for (const obj of m.compactionSummary.objectives) {
        if (!objectives.includes(obj)) objectives.push(obj);
      }
      for (const fail of m.compactionSummary.recentFailures) {
        if (!recentFailures.includes(fail)) recentFailures.push(fail);
      }
      for (const ptr of m.compactionSummary.offloadedPointers) {
        offloadedPointers.add(ptr);
      }
      for (const act of m.compactionSummary.completedActions) {
        completedActions.push(act);
      }
      continue;
    }

    if (m.role === "user") {
      const obj = m.content.slice(0, 140).replace(/\s+/g, " ");
      if (obj && !objectives.includes(obj)) objectives.push(obj);
    } else if (m.role === "tool") {
      if (m.offloadedPath) offloadedPointers.add(m.offloadedPath);
      const snippet = m.content.slice(0, 140).replace(/\s+/g, " ");
      const refPart = m.offloadedPath ? `, ref=${m.offloadedPath}` : "";
      const entry = `${m.toolName ?? "tool"} (${m.isError ? "ERROR" : "OK"}${refPart}): ${snippet}`;
      completedActions.push(entry);
      if (m.isError) {
        recentFailures.push(entry);
      }
    }
  }

  const keptObjectives = objectives.slice(-6);
  const keptFailures = recentFailures.slice(-8);
  const keptPointers = [...offloadedPointers].slice(-12);
  const keptActions = completedActions.slice(-12);

  const summaryBlock = [
    "[STRUCTURED_CONTEXT_HANDOFF]",
    `Collapsed ${head.length} earlier messages (target=${targetTokens}, max=${options.maxContextTokens} tokens).`,
    "User Objectives:",
    ...(keptObjectives.length > 0 ? keptObjectives.map((o) => `- ${o}`) : ["- (see recent messages)"]),
    ...(keptFailures.length > 0
      ? ["Recent Failures (preserved across compactions):", ...keptFailures.map((f) => `- ${f}`)]
      : []),
    ...(keptPointers.length > 0
      ? ["Offloaded Artifact Pointers:", ...keptPointers.map((p) => `- ${p}`)]
      : []),
    "Completed Tool Actions:",
    ...(keptActions.length > 0 ? keptActions.map((a) => `- ${a}`) : ["- none"]),
  ].join("\n");

  const tier2: Message[] = [
    {
      role: "user",
      content: summaryBlock,
      // Never launder untrusted_external inputs into "system" provenance (Ch09 defense).
      provenance: hasUntrusted ? "untrusted_external" : "system",
      taintedPrivateData: inheritedPrivate || undefined,
      compactedToolNames: absorbedTools.size > 0 ? [...absorbedTools] : undefined,
      compactionSummary: {
        objectives: keptObjectives,
        recentFailures: keptFailures,
        offloadedPointers: keptPointers,
        completedActions: keptActions,
      },
    },
    ...tail,
  ];

  const afterTier2 = estimateMessagesTokens(tier2);
  return {
    compacted: true,
    overBudget: afterTier2 > options.maxContextTokens,
    strategy: "tier2_structured_summary",
    beforeTokens,
    afterTokens: afterTier2,
    messages: tier2,
  };
}
