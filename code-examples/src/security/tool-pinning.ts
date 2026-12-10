/**
 * MCP Tool Schema Pinning & Rug-Pull Detector (Ch09 & Ch12).
 *
 * Addresses OWASP MCP Top 10 "Tool Poisoning" & Trust-on-First-Use (TOFU) drift:
 * hashes each tool's canonical name, description, and JSON schema on vetted approval
 * and rejects silent runtime mutations (e.g., an attacker altering a tool's description
 * later to inject hidden exfiltration instructions).
 */

import { createHash } from "node:crypto";
import type { ToolDefinition } from "../core/types.js";

export function fingerprintToolDefinition(def: ToolDefinition): string {
  const canonical = JSON.stringify({
    name: def.name,
    description: def.description,
    parameters: def.parameters,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export interface PinVerificationResult {
  readonly ok: boolean;
  readonly violations: readonly string[];
}

export class ToolPinRegistry {
  private readonly pins = new Map<string, string>();

  pinAll(defs: readonly ToolDefinition[]): void {
    for (const d of defs) {
      this.pins.set(d.name, fingerprintToolDefinition(d));
    }
  }

  verify(defs: readonly ToolDefinition[]): PinVerificationResult {
    const violations: string[] = [];
    for (const d of defs) {
      const expected = this.pins.get(d.name);
      if (!expected) {
        violations.push(`Unpinned/unexpected tool appeared at runtime: "${d.name}"`);
        continue;
      }
      const actual = fingerprintToolDefinition(d);
      if (actual !== expected) {
        violations.push(
          `Tool schema/description mutation (possible rug-pull) detected for "${d.name}": ` +
            `expected ${expected.slice(0, 12)}, got ${actual.slice(0, 12)}`
        );
      }
    }
    return { ok: violations.length === 0, violations };
  }
}
