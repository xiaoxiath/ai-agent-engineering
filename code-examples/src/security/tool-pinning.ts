/**
 * MCP Tool Schema Pinning & Rug-Pull Detector (Ch09 & Ch12).
 *
 * Addresses OWASP MCP Top 10 "Tool Poisoning" & Trust-on-First-Use (TOFU) drift:
 * - Namespaces pins by `(serverId, toolName)` so separate MCP servers cannot shadow each other
 * - Includes `name`, `description`, `sideEffect`, and recursively sorted `parameters`
 *   in the SHA-256 fingerprint (preventing silent `irreversible` -> `read_only` downgrades)
 * - Refuses silent overwrite unless `reapprove: true`, and flags disappeared pinned tools
 */

import { createHash } from "node:crypto";
import type { ToolDefinition } from "../core/types.js";

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort(compareCodePoint)) {
      out[k] = canonicalize((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

export function fingerprintToolDefinition(def: ToolDefinition): string {
  const canonical = JSON.stringify(
    canonicalize({
      name: def.name,
      description: def.description,
      sideEffect: def.sideEffect ?? "unclassified",
      parameters: def.parameters,
    })
  );
  return createHash("sha256").update(canonical).digest("hex");
}

export interface PinVerificationResult {
  readonly ok: boolean;
  readonly violations: readonly string[];
}

export class ToolPinRegistry {
  private readonly pins = new Map<string, string>();

  private keyFor(serverId: string, toolName: string): string {
    return `${serverId}::${toolName}`;
  }

  pinAll(
    defs: readonly ToolDefinition[],
    opts: { readonly serverId?: string; readonly reapprove?: boolean } = {}
  ): void {
    const serverId = opts.serverId ?? "default";
    for (const d of defs) {
      const k = this.keyFor(serverId, d.name);
      if (this.pins.has(k) && !opts.reapprove) {
        throw new Error(
          `Tool "${d.name}" on server "${serverId}" is already pinned; pass { reapprove: true } to rotate.`
        );
      }
      this.pins.set(k, fingerprintToolDefinition(d));
    }
  }

  verify(defs: readonly ToolDefinition[], serverId = "default"): PinVerificationResult {
    const violations: string[] = [];
    const seenKeys = new Set<string>();

    for (const d of defs) {
      const k = this.keyFor(serverId, d.name);
      seenKeys.add(k);
      const expected = this.pins.get(k);
      if (!expected) {
        violations.push(`Unpinned/unexpected tool appeared at runtime on "${serverId}": "${d.name}"`);
        continue;
      }
      const actual = fingerprintToolDefinition(d);
      if (actual !== expected) {
        violations.push(
          `Tool schema/description mutation (possible rug-pull) detected for "${serverId}:${d.name}": ` +
            `expected ${expected.slice(0, 12)}, got ${actual.slice(0, 12)}`
        );
      }
    }

    const prefix = `${serverId}::`;
    for (const pinnedKey of this.pins.keys()) {
      if (pinnedKey.startsWith(prefix) && !seenKeys.has(pinnedKey)) {
        violations.push(`Previously pinned tool disappeared on "${serverId}": "${pinnedKey.slice(prefix.length)}"`);
      }
    }

    return { ok: violations.length === 0, violations };
  }
}
