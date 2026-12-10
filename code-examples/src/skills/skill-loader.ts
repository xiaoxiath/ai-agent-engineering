/**
 * Agent Skills (SKILL.md) & AGENTS.md Progressive-Disclosure Loader (Ch04).
 *
 * Follows the open Agent Skills specification (agentskills.io, donated to Linux
 * Foundation AAIF on 2026-10-22):
 *   Stage 1 (Discovery): Load lightweight YAML frontmatter (name + description) only.
 *   Stage 2 (Activation): Load full SKILL.md markdown instructions on demand.
 *   Stage 3 (Execution): Resolve bundled references/ or scripts/ inside the skill folder.
 */

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface SkillMetadata {
  readonly name: string;
  readonly description: string;
  readonly dirPath: string;
  readonly skillFilePath: string;
  readonly warnings?: readonly string[];
}

export interface LoadedSkill extends SkillMetadata {
  readonly instructions: string;
}

/**
 * Lightweight YAML frontmatter parser supporting `key: value` pairs and basic
 * folded/literal block scalars (`>`, `>-`, `|`, `|-`).
 * For arbitrary nested YAML in production, swap in a full YAML 1.2 parser.
 */
export function parseSkillFrontmatter(raw: string): {
  readonly frontmatter: Record<string, string>;
  readonly body: string;
} {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    throw new Error("SKILL.md is missing valid YAML frontmatter delimited by ---");
  }
  const fmLines = (match[1] ?? "").split(/\r?\n/);
  const body = (match[2] ?? "").trim();
  const frontmatter: Record<string, string> = {};

  for (let i = 0; i < fmLines.length; i++) {
    const rawLine = fmLines[i] ?? "";
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colon = rawLine.indexOf(":");
    if (colon <= 0) continue;

    const key = rawLine.slice(0, colon).trim();
    const rest = rawLine.slice(colon + 1).trim();

    if (rest === ">" || rest === ">-" || rest === "|" || rest === "|-") {
      const blockLines: string[] = [];
      while (i + 1 < fmLines.length) {
        const nextLine = fmLines[i + 1] ?? "";
        if (nextLine.startsWith(" ") || nextLine.startsWith("\t")) {
          blockLines.push(nextLine.trim());
          i++;
        } else if (nextLine.trim() === "") {
          blockLines.push("");
          i++;
        } else {
          break;
        }
      }
      frontmatter[key] = rest.startsWith(">")
        ? blockLines.filter((l) => l.length > 0).join(" ").trim()
        : blockLines.join("\n").trim();
    } else {
      frontmatter[key] = rest.replace(/^["']|["']$/g, "");
    }
  }

  return { frontmatter, body };
}

/**
 * Stage 1: Scan a skills root directory and collect only name/description metadata.
 * Hard block: missing `description` skips the skill (the model cannot route without it).
 * Missing `name` falls back to directory name with a non-fatal warning.
 */
export async function discoverSkills(skillsRoot: string): Promise<SkillMetadata[]> {
  const entries = await readdir(skillsRoot, { withFileTypes: true });
  const discovered: SkillMetadata[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dirPath = path.join(skillsRoot, entry.name);
    const skillFilePath = path.join(dirPath, "SKILL.md");
    try {
      const raw = await readFile(skillFilePath, "utf8");
      const { frontmatter } = parseSkillFrontmatter(raw);
      if (!frontmatter.description) continue;

      const warnings: string[] = [];
      const resolvedName = frontmatter.name || entry.name;
      if (!frontmatter.name) {
        warnings.push(`Missing frontmatter "name"; fell back to directory "${entry.name}".`);
      } else if (frontmatter.name !== entry.name) {
        warnings.push(
          `Frontmatter name "${frontmatter.name}" differs from directory "${entry.name}" (spec requires match).`
        );
      }

      discovered.push({
        name: resolvedName,
        description: frontmatter.description,
        dirPath,
        skillFilePath,
        warnings: warnings.length > 0 ? warnings : undefined,
      });
    } catch {
      // Directory has no valid SKILL.md
    }
  }

  return discovered.sort((a, b) => compareCodePoint(a.name, b.name));
}

/** Formats minimal Stage-1 skill catalog for injection into the cache-stable system prefix. */
export function formatSkillDiscoveryIndex(skills: readonly SkillMetadata[]): string {
  if (skills.length === 0) return "";
  return skills.map((s) => `- ${s.name}: ${s.description}`).join("\n");
}

/** Stage 2: Load full procedural instructions only when a specific skill is activated. */
export async function activateSkill(skill: SkillMetadata): Promise<LoadedSkill> {
  const raw = await readFile(skill.skillFilePath, "utf8");
  const { body } = parseSkillFrontmatter(raw);
  return { ...skill, instructions: body };
}

/** Reads optional repository-level AGENTS.md contract if present. */
export async function loadAgentsContract(workspaceRoot: string): Promise<string | undefined> {
  try {
    return await readFile(path.join(workspaceRoot, "AGENTS.md"), "utf8");
  } catch {
    return undefined;
  }
}
