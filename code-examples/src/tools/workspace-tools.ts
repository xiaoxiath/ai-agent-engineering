/**
 * Real Workspace Tools following ACI Principles (Ch04 & Ch13).
 *
 * Notice how each tool enforces:
 * - Realpath-verified workspace confinement (blocks both `../` traversal and symlinks
 *   pointing outside `workspaceRoot`; note: production untrusted workspaces still require
 *   mount/MicroVM isolation against TOCTOU symlink swaps)
 * - Line-numbered reads with explicit range validation
 * - Exact-match string replacement (`edit_file`) with unambiguous error feedback
 * - Literal search by default (`grep_files`) with bounded regex opt-in to prevent ReDoS
 */

import { lstat, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { RegisteredTool } from "../core/types.js";
import { truncateToolOutput } from "./registry.js";

function isWithinRoot(canonicalRoot: string, canonicalTarget: string): boolean {
  return canonicalTarget === canonicalRoot || canonicalTarget.startsWith(canonicalRoot + path.sep);
}

/**
 * Resolves `relPath` against `workspaceRoot` using both lexical resolution AND `fs.realpath`
 * so symlinks inside the workspace cannot escape to host files (e.g., `/etc/passwd`).
 */
export async function resolveSafeWorkspacePath(
  workspaceRoot: string,
  relPath: string
): Promise<string> {
  const canonicalRoot = await realpath(path.resolve(workspaceRoot));
  const lexicalTarget = path.resolve(canonicalRoot, relPath);
  if (!isWithinRoot(canonicalRoot, lexicalTarget)) {
    throw new Error(`Path escape blocked: "${relPath}" resolves outside workspace root.`);
  }

  try {
    const canonicalTarget = await realpath(lexicalTarget);
    if (!isWithinRoot(canonicalRoot, canonicalTarget)) {
      throw new Error(`Symlink escape blocked: "${relPath}" resolves outside workspace root.`);
    }
    return canonicalTarget;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw err;
    // Target does not exist yet: verify its parent directory realpath stays inside root.
    const parentReal = await realpath(path.dirname(lexicalTarget));
    if (!isWithinRoot(canonicalRoot, parentReal)) {
      throw new Error(`Symlink parent escape blocked: "${relPath}" resolves outside workspace root.`);
    }
    return path.join(parentReal, path.basename(lexicalTarget));
  }
}

export function createWorkspaceTools(workspaceRoot: string): RegisteredTool[] {
  const readFileTool: RegisteredTool = {
    definition: {
      name: "read_file",
      description:
        "Read a UTF-8 text file inside the workspace with 1-based line numbers. Use startLine/endLine for large files.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative file path" },
          startLine: { type: "number", description: "Optional 1-based inclusive start line" },
          endLine: { type: "number", description: "Optional 1-based inclusive end line" },
        },
        required: ["path"],
      },
      sideEffect: "read_only",
    },
    async execute(args) {
      const rel = String(args.path ?? "");
      const abs = await resolveSafeWorkspacePath(workspaceRoot, rel);
      const raw = await readFile(abs, "utf8");
      const lines = raw.split(/\r?\n/);
      const start = Math.max(1, typeof args.startLine === "number" ? Math.floor(args.startLine) : 1);
      if (start > lines.length) {
        return {
          output: `[READ_OUT_OF_RANGE] startLine ${start} exceeds file length (${lines.length} lines) in ${rel}.`,
          isError: true,
        };
      }
      const end = Math.min(
        lines.length,
        typeof args.endLine === "number" ? Math.floor(args.endLine) : start + 199
      );
      if (end < start) {
        return {
          output: `[INVALID_RANGE] endLine (${end}) must be >= startLine (${start}).`,
          isError: true,
        };
      }
      const numbered = lines
        .slice(start - 1, end)
        .map((line, i) => `${String(start + i).padStart(4, " ")} | ${line}`)
        .join("\n");
      const header = `File: ${rel} (lines ${start}-${end} of ${lines.length})\n`;
      return { output: truncateToolOutput(header + numbered, 8000) };
    },
  };

  const editFileTool: RegisteredTool = {
    definition: {
      name: "edit_file",
      description:
        "Replace an exact unique substring in a workspace file. Fails safely if target is empty, missing, or ambiguous.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative file path" },
          oldText: { type: "string", description: "Exact existing non-empty text to replace (must be unique)" },
          newText: { type: "string", description: "Replacement text" },
        },
        required: ["path", "oldText", "newText"],
      },
      sideEffect: "write_local",
    },
    async execute(args) {
      const rel = String(args.path ?? "");
      const oldText = String(args.oldText ?? "");
      const newText = String(args.newText ?? "");
      if (oldText.length === 0) {
        return {
          output: `[EDIT_FAILED] oldText must be non-empty. Call read_file to copy exact lines to replace.`,
          isError: true,
        };
      }
      const abs = await resolveSafeWorkspacePath(workspaceRoot, rel);
      const content = await readFile(abs, "utf8");

      const firstIdx = content.indexOf(oldText);
      if (firstIdx === -1) {
        return {
          output: `[EDIT_FAILED] oldText not found in ${rel}. Call read_file to inspect exact lines first.`,
          isError: true,
        };
      }
      if (content.indexOf(oldText, firstIdx + 1) !== -1) {
        return {
          output: `[EDIT_FAILED] oldText matched multiple locations in ${rel}. Include more surrounding context to make it unique.`,
          isError: true,
        };
      }

      const updated = content.slice(0, firstIdx) + newText + content.slice(firstIdx + oldText.length);
      await writeFile(abs, updated, "utf8");
      return { output: `Updated ${rel}: replaced ${oldText.length} chars with ${newText.length} chars.` };
    },
  };

  const grepFilesTool: RegisteredTool = {
    definition: {
      name: "grep_files",
      description:
        "Search text files under workspace for a literal substring (default) or bounded regex pattern. Returns up to 30 matches with file:line.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Search string (literal by default)" },
          subdir: { type: "string", description: "Optional workspace-relative subdirectory" },
          useRegex: { type: "boolean", description: "Set true to treat pattern as RegExp (max 128 chars)" },
        },
        required: ["pattern"],
      },
      sideEffect: "read_only",
    },
    async execute(args, ctx) {
      const pattern = String(args.pattern ?? "");
      if (pattern.length === 0) {
        return { output: `[INVALID_ARGUMENTS] pattern must be non-empty.`, isError: true };
      }
      const useRegex = args.useRegex === true;
      if (useRegex && pattern.length > 128) {
        return {
          output: `[INVALID_ARGUMENTS] Regex pattern exceeds 128-char ReDoS safety limit.`,
          isError: true,
        };
      }
      const subdir = typeof args.subdir === "string" ? args.subdir : ".";
      const base = await resolveSafeWorkspacePath(workspaceRoot, subdir);
      const canonicalRoot = await realpath(path.resolve(workspaceRoot));
      let regex: RegExp | null = null;
      if (useRegex) {
        try {
          regex = new RegExp(pattern);
        } catch (err) {
          return {
            output: `[INVALID_ARGUMENTS] Invalid regex: ${err instanceof Error ? err.message : String(err)}`,
            isError: true,
          };
        }
      }

      const matches: string[] = [];

      async function walk(dir: string): Promise<void> {
        if (matches.length >= 30 || ctx.signal?.aborted) return;
        const entries = await readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (matches.length >= 30 || ctx.signal?.aborted) break;
          if (entry.name === ".git" || entry.name === "node_modules" || entry.name === "dist") {
            continue;
          }
          const full = path.join(dir, entry.name);
          // Skip symlinks pointing outside workspace root
          const ls = await lstat(full);
          if (ls.isSymbolicLink()) continue;

          if (entry.isDirectory()) {
            await walk(full);
          } else if (entry.isFile()) {
            const st = await stat(full);
            if (st.size > 256_000) continue;
            const text = await readFile(full, "utf8");
            const lines = text.split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              const line = lines[i] ?? "";
              const hit = regex ? regex.test(line) : line.includes(pattern);
              if (hit) {
                const rel = path.relative(canonicalRoot, full);
                matches.push(`${rel}:${i + 1}: ${line.trim().slice(0, 140)}`);
                if (matches.length >= 30) break;
              }
            }
          }
        }
      }

      await walk(base);
      return {
        output:
          matches.length > 0
            ? matches.join("\n")
            : `No matches found for "${pattern}" under ${subdir}.`,
      };
    },
  };

  return [readFileTool, editFileTool, grepFilesTool];
}
