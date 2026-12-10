/**
 * Least-Agency Policy Engine & Lethal-Trifecta Taint Guard (Ch09).
 *
 * Implements two structural defenses grounded in:
 * 1. Simon Willison's "Lethal Trifecta" (2025): block external exfiltration tools
 *    once the current session context has ingested BOTH private data AND untrusted
 *    external content, unless explicitly authorized by a human.
 * 2. OWASP Top 10 for Agentic Applications (2026) & CaMeL capability philosophy:
 *    enforce deterministic policy outside the LLM instead of trusting system prompts.
 */

import type { HarnessHooks, PreToolDecision } from "../core/hooks.js";
import type { Message, ToolDefinition } from "../core/types.js";

export interface PolicyRuleConfig {
  readonly toolDefinitions: readonly ToolDefinition[];
  /** Explicit tool names that always require human approval (irreversible actions). */
  readonly requireApprovalTools?: readonly string[];
  /** Explicit tool names completely denied in this environment. */
  readonly deniedTools?: readonly string[];
  /** Names of tools considered private-data readers. */
  readonly privateDataTools?: readonly string[];
  /** Pre-approved tool call IDs granted after a HITL resume. */
  readonly approvedCallIds?: ReadonlySet<string>;
}

export function detectLethalTrifectaExposure(
  messages: readonly Message[],
  privateDataTools: ReadonlySet<string>
): { readonly hasPrivateData: boolean; readonly hasUntrustedContent: boolean } {
  let hasPrivateData = false;
  let hasUntrustedContent = false;

  for (const m of messages) {
    if (m.provenance === "untrusted_external") {
      hasUntrustedContent = true;
    }
    if (m.role === "tool" && m.toolName && privateDataTools.has(m.toolName)) {
      hasPrivateData = true;
    }
  }
  return { hasPrivateData, hasUntrustedContent };
}

export function createPolicyHook(config: PolicyRuleConfig): HarnessHooks {
  const defMap = new Map(config.toolDefinitions.map((d) => [d.name, d]));
  const denied = new Set(config.deniedTools ?? []);
  const requireApproval = new Set(config.requireApprovalTools ?? []);
  const privateReaders = new Set(config.privateDataTools ?? []);
  const approvedIds = config.approvedCallIds ?? new Set<string>();

  return {
    preToolUse({ toolCall, messages }): PreToolDecision {
      if (denied.has(toolCall.name)) {
        return {
          action: "deny",
          reason: `Tool "${toolCall.name}" is explicitly denied by environment policy.`,
        };
      }

      if (approvedIds.has(toolCall.id)) {
        return { action: "allow" };
      }

      const def = defMap.get(toolCall.name);

      // Structural Lethal Trifecta barrier:
      // Private data + Untrusted external content + External network exfiltration => BLOCK
      if (def?.sideEffect === "external_network") {
        const exposure = detectLethalTrifectaExposure(messages, privateReaders);
        if (exposure.hasPrivateData && exposure.hasUntrustedContent) {
          return {
            action: "deny",
            reason:
              `Lethal Trifecta guard blocked "${toolCall.name}": session contains both private data ` +
              `and untrusted external content; outbound communication is prohibited without isolation.`,
          };
        }
      }

      if (requireApproval.has(toolCall.name) || def?.sideEffect === "irreversible") {
        return {
          action: "ask_human",
          reason: `Tool "${toolCall.name}" performs an irreversible action and requires explicit human approval.`,
        };
      }

      return { action: "allow" };
    },
  };
}
