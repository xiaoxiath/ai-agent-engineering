/**
 * Fail-Closed Least-Agency Policy Engine & Monotonic Lethal-Trifecta Guard (Ch09).
 *
 * Implements three structural defenses:
 * 1. Fail-Closed defaults: unknown tools are DENIED; tools with missing `sideEffect`
 *    default to requiring human approval (`irreversible`).
 * 2. Monotonic Lethal Trifecta Guard (Simon Willison, 2025): tracks private-data +
 *    untrusted-external exposure across both live messages AND compacted summaries
 *    (`compactedToolNames` / `taintedPrivateData`) so compaction never launders taint.
 * 3. Action-Bound Single-Use Approvals: human approvals bind `(sessionId, callId,
 *    toolName, sha256(sortedArgs))` and are atomically consumed on first execution.
 */

import { createHash } from "node:crypto";
import type { HarnessHooks, PreToolDecision } from "../core/hooks.js";
import type { Message, ToolCall, ToolDefinition } from "../core/types.js";

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Direct canonical JSON serializer that preserves ALL own enumerable keys—including
 * `"__proto__"` from `JSON.parse`—without rebuilding intermediate plain objects.
 */
function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const entries = Object.keys(obj)
    .sort(compareCodePoint)
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`);
  return `{${entries.join(",")}}`;
}

/** Computes a deterministic SHA-256 fingerprint over tool name + canonicalized arguments. */
export function fingerprintToolInvocation(
  toolName: string,
  args: Record<string, unknown>
): string {
  const payload = `{"args":${canonicalJsonStringify(args)},"toolName":${JSON.stringify(toolName)}}`;
  return createHash("sha256").update(payload).digest("hex");
}

export interface ApprovalGrant {
  readonly sessionId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly argsHash: string;
  readonly approvedBy: string;
  /** Must be explicitly true to allow an outbound network action in a tainted session. */
  readonly allowTaintedOutbound?: boolean;
  /** Optional wall-clock expiration timestamp (epoch ms); expired grants are denied fail-closed. */
  readonly expiresAt?: number;
  /** Optional business-state digest captured at approval time to detect state drift before resume. */
  readonly expectedStateHash?: string;
}

export function createApprovalGrant(params: {
  readonly sessionId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly arguments: Record<string, unknown>;
  readonly approvedBy: string;
  readonly allowTaintedOutbound?: boolean;
  readonly expiresAt?: number;
  readonly expectedStateHash?: string;
}): ApprovalGrant {
  return {
    sessionId: params.sessionId,
    callId: params.callId,
    toolName: params.toolName,
    argsHash: fingerprintToolInvocation(params.toolName, params.arguments),
    approvedBy: params.approvedBy,
    allowTaintedOutbound: params.allowTaintedOutbound,
    expiresAt: params.expiresAt,
    expectedStateHash: params.expectedStateHash,
  };
}

export interface PolicyRuleConfig {
  readonly toolDefinitions: readonly ToolDefinition[];
  /** Explicit tool names that always require human approval. */
  readonly requireApprovalTools?: readonly string[];
  /** Explicit tool names completely denied in this environment. */
  readonly deniedTools?: readonly string[];
  /** Names of tools considered private-data readers. */
  readonly privateDataTools?: readonly string[];
  /**
   * Single-use action-bound approvals (SHA-256 parameter digest held in trusted control-plane
   * memory; across untrusted channels/nodes, add HMAC or asymmetric signature verification).
   */
  readonly approvalGrants?: readonly ApprovalGrant[];
  /** Optional clock provider (epoch ms) for deterministic expiration checks. */
  readonly now?: () => number;
  /** Optional live business-state digest resolver checked against `grant.expectedStateHash`. */
  readonly getStateHash?: (toolCall: ToolCall) => string;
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
    if (m.taintedPrivateData) {
      hasPrivateData = true;
    }
    if (m.role === "tool" && m.toolName && privateDataTools.has(m.toolName)) {
      hasPrivateData = true;
    }
    if (m.compactedToolNames?.some((t) => privateDataTools.has(t))) {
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
  const remainingGrants = new Map<string, ApprovalGrant>();
  for (const g of config.approvalGrants ?? []) {
    remainingGrants.set(`${g.sessionId}::${g.callId}`, g);
  }

  return {
    preToolUse({ sessionId, toolCall, messages, phase }): PreToolDecision {
      const consumeGrant = phase !== "precheck";

      // 1. Explicit environment denylist always wins (cannot be overridden)
      if (denied.has(toolCall.name)) {
        return {
          action: "deny",
          reason: `Tool "${toolCall.name}" is explicitly denied by environment policy.`,
        };
      }

      // 2. Fail-Closed on unregistered tools
      const def = defMap.get(toolCall.name);
      if (!def) {
        return {
          action: "deny",
          reason: `Tool "${toolCall.name}" is not registered in policy toolDefinitions (fail-closed).`,
        };
      }

      const grantKey = `${sessionId}::${toolCall.id}`;
      const grant = remainingGrants.get(grantKey);
      const argsHash = fingerprintToolInvocation(toolCall.name, toolCall.arguments);
      const grantMatches =
        grant !== undefined &&
        grant.toolName === toolCall.name &&
        grant.argsHash === argsHash;

      if (grantMatches && grant.expiresAt !== undefined) {
        const currentNow = (config.now ?? Date.now)();
        if (currentNow > grant.expiresAt) {
          if (consumeGrant) remainingGrants.delete(grantKey);
          return {
            action: "deny",
            reason: `Approval grant for "${toolCall.name}" expired at ${new Date(grant.expiresAt).toISOString()} (fail-closed).`,
          };
        }
      }

      if (grantMatches && grant.expectedStateHash !== undefined) {
        if (!config.getStateHash) {
          return {
            action: "deny",
            reason: `Approval grant for "${toolCall.name}" requires business-state verification, but no getStateHash resolver is configured (fail-closed).`,
          };
        }
        const liveStateHash = config.getStateHash(toolCall);
        if (liveStateHash !== grant.expectedStateHash) {
          if (consumeGrant) remainingGrants.delete(grantKey);
          return {
            action: "deny",
            reason: `Business state drifted for "${toolCall.name}" since human approval (expected=${grant.expectedStateHash}, live=${liveStateHash}); re-approval required.`,
          };
        }
      }

      // 3. Structural Lethal Trifecta barrier runs BEFORE generic approval bypass
      if (def.sideEffect === "external_network") {
        const exposure = detectLethalTrifectaExposure(messages, privateReaders);
        if (exposure.hasPrivateData && exposure.hasUntrustedContent) {
          if (grantMatches && grant.allowTaintedOutbound) {
            if (consumeGrant) remainingGrants.delete(grantKey);
            return { action: "allow" };
          }
          return {
            action: "deny",
            reason:
              `Lethal Trifecta guard blocked "${toolCall.name}": session contains both private data ` +
              `and untrusted external content; outbound communication is prohibited without isolation.`,
          };
        }
      }

      // 4. Irreversible or unclassified tools default to human approval (fail-closed)
      const needsApproval =
        requireApproval.has(toolCall.name) ||
        def.sideEffect === "irreversible" ||
        def.sideEffect === undefined;

      if (needsApproval) {
        if (grantMatches) {
          if (consumeGrant) remainingGrants.delete(grantKey); // Single-use atomic consumption at execution
          return { action: "allow" };
        }
        return {
          action: "ask_human",
          reason: `Tool "${toolCall.name}" requires explicit human approval bound to its exact arguments.`,
        };
      }

      return { action: "allow" };
    },
  };
}
