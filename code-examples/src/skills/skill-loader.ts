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

export interface SkillMetadata {
  readonly name: string;
  readonly description: string;
  readonly dirPath: string;
  readonly skillFilePath: string;
}

export interface LoadedSkill extends SkillMetadata {
  readonly instructions: string;
}

export function parseSkillFrontmatter(raw: string): {
  readonly frontmatter: Record<string, string>;
  readonly body: string;
} {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    throw new Error("SKILL.md is missing valid YAML frontmatter delimited by ---");
  }
  const fmBlock = match[1] ?? "";
  const body = (match[2] ?? "").trim();
  const frontmatter: Record<string, string> = {};

  for (const line of fmBlock.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colon = trimmed.indexOf(":");
    if (colon <= 0) continue;
    const key = trimmed.slice(0, colon).trim();
    const val = trimmed
      .slice(colon + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    frontmatter[key] = val;
  }

  return { frontmatter, body };
}

/** Stage 1: Scan a skills root directory and collect only name/description metadata. */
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
      if (frontmatter.name && frontmatter.description) {
        discovered.push({
          name: frontmatter.name,
          description: frontmatter.description,
          dirPath,
          skillFilePath,
        });
      }
    } catch {
      // Ignore directories without valid SKILL.md
    }
  }

  return discovered.sort((a, b) => a.name.localeCompare(b.name));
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
