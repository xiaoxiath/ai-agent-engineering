/**
 * Real Workspace Tools following ACI Principles (Ch04 & Ch13).
 *
 * Notice how each tool enforces:
 * - Path traversal protection (jailed to `workspaceRoot`)
 * - Line-numbered reads with explicit range slicing
 * - Exact-match string replacement (`edit_file`) with unambiguous error feedback
 * - Bounded grep output so large repos never blow up the context window
 */

import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { RegisteredTool } from "../core/types.js";
import { truncateToolOutput } from "./registry.js";

export function resolveSafeWorkspacePath(workspaceRoot: string, relPath: string): string {
  const root = path.resolve(workspaceRoot);
  const target = path.resolve(root, relPath);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`Path escape blocked: "${relPath}" resolves outside workspace root.`);
  }
  return target;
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
      const abs = resolveSafeWorkspacePath(workspaceRoot, rel);
      const raw = await readFile(abs, "utf8");
      const lines = raw.split(/\r?\n/);
      const start = Math.max(1, typeof args.startLine === "number" ? args.startLine : 1);
      const end = Math.min(
        lines.length,
        typeof args.endLine === "number" ? args.endLine : start + 199
      );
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
        "Replace an exact unique substring in a workspace file. Fails safely if target is missing or ambiguous.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative file path" },
          oldText: { type: "string", description: "Exact existing text to replace (must be unique)" },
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
      const abs = resolveSafeWorkspacePath(workspaceRoot, rel);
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
        "Search text files under workspace for a substring or regex pattern. Returns up to 30 matches with file:line.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Regex pattern to search for" },
          subdir: { type: "string", description: "Optional workspace-relative subdirectory" },
        },
        required: ["pattern"],
      },
      sideEffect: "read_only",
    },
    async execute(args) {
      const pattern = String(args.pattern ?? "");
      const subdir = typeof args.subdir === "string" ? args.subdir : ".";
      const base = resolveSafeWorkspacePath(workspaceRoot, subdir);
      const regex = new RegExp(pattern);
      const matches: string[] = [];

      async function walk(dir: string): Promise<void> {
        if (matches.length >= 30) return;
        const entries = await readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (matches.length >= 30) break;
          if (entry.name === ".git" || entry.name === "node_modules" || entry.name === "dist") {
            continue;
          }
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            await walk(full);
          } else if (entry.isFile()) {
            const st = await stat(full);
            if (st.size > 256_000) continue;
            const text = await readFile(full, "utf8");
            const lines = text.split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              const line = lines[i] ?? "";
              if (regex.test(line)) {
                const rel = path.relative(workspaceRoot, full);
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
            : `No matches found for pattern /${pattern}/ under ${subdir}.`,
      };
    },
  };

  return [readFileTool, editFileTool, grepFilesTool];
}
