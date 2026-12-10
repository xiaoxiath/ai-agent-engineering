/**
 * Zero-Mock Local Infrastructure Lab: Safe Workspace Hygiene over Real HTTP MCP (Appendix A / Ch04 / Ch08 / Ch12).
 *
 * Demonstrates real local infrastructure with zero network/filesystem/HTTP mocks:
 * 1. Real loopback HTTP MCP 2026-07-28 server (`node:http` on `127.0.0.1`) exposing:
 *    - `audit_workspace` (read-only): walks disk with `lstat`, skips symlinks, scans scripts
 *      for hardcoded path references, and classifies artifacts into green / yellow / protected.
 *    - `stage_for_cleanup` (irreversible, HITL-gated): NEVER calls `rm`; enforces 4 defense-in-depth
 *      safety gates (no traversal/symlink along any segment, protected/referenced refusal,
 *      idempotent staging via `executeIdempotentEffect`) and moves approved items into `_to-clean/`.
 * 2. Real cross-restart persistence:
 *    - Phase 1 audits over real HTTP to Server A, attempts `stage_for_cleanup`, pauses on
 *      `interrupted_for_approval`, and atomically saves checkpoint + JSONL events to disk.
 *    - Server A is completely shut down; a brand-new HTTP MCP Server B starts on a new port
 *      with fresh `FileCheckpointStore` & `JsonlEventStore` instances.
 *    - Phase 2 verifies MCP tool SHA-256 pins against Server B, mints a bound single-use
 *      `ApprovalGrant`, resumes `runAgentLoop` over real HTTP, verifies physical move into
 *      `_to-clean/` while referenced files stay untouched, and confirms idempotent HTTP replay.
 */

import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runAgentLoop } from "../core/agent-loop.js";
import { EventBus } from "../core/events.js";
import { ScriptedModelProvider } from "../core/mock-provider.js";
import type { RegisteredTool, ToolCall, ToolDefinition } from "../core/types.js";
import {
  createMcpRemoteTool,
  startMcpHttpServer,
  StatelessMcpHttpClient,
} from "../protocols/mcp-http-server.js";
import {
  executeIdempotentEffect,
  FileCheckpointStore,
  type SessionCheckpoint,
} from "../runtime/durable-runner.js";
import { JsonlEventStore } from "../runtime/event-store.js";
import { createApprovalGrant, createPolicyHook } from "../security/policy-engine.js";
import { ToolPinRegistry } from "../security/tool-pinning.js";

export type HygieneCategory = "green" | "yellow" | "protected";

export interface AuditedEntry {
  readonly path: string;
  readonly bytes: number;
  readonly category: HygieneCategory;
  readonly reason: string;
}

export interface WorkspaceAuditReport {
  readonly workspaceRoot: string;
  readonly entries: readonly AuditedEntry[];
  readonly skippedSymlinks: readonly string[];
  readonly referencedPaths: readonly string[];
}

const PROTECTED_TOP_LEVEL = new Set([".git", "_to-clean", "src", "package.json", "package-lock.json", "AGENTS.md"]);
const SCAN_TEXT_EXTS = new Set([".mjs", ".js", ".ts", ".json", ".sh", ".md", ".yaml", ".yml"]);
const GREEN_EXTS = new Set([".tmp", ".log", ".bak"]);
const GREEN_DIRS = new Set(["cache", ".cache", "dist", "tmp"]);

function normalizeRelPosix(relPath: string): string {
  const trimmed = relPath.trim().replaceAll("\\", "/").replace(/^\.\//, "");
  return trimmed;
}

/**
 * Verifies every path segment inside `workspaceRoot` is free of traversal and symlinks.
 */
async function resolveNoSymlinkPath(
  canonicalRoot: string,
  rawRelPath: string
): Promise<{ absPath: string; relPosix: string }> {
  const relPosix = normalizeRelPosix(rawRelPath);
  if (!relPosix || relPosix === "." || relPosix === ".." || path.isAbsolute(relPosix)) {
    throw new Error(`Invalid relative workspace path: "${rawRelPath}"`);
  }
  const segments = relPosix.split("/");
  if (segments.some((s) => !s || s === "." || s === "..")) {
    throw new Error(`Path traversal segment blocked: "${rawRelPath}"`);
  }

  let current = canonicalRoot;
  for (const seg of segments) {
    current = path.join(current, seg);
    const st = await lstat(current);
    if (st.isSymbolicLink()) {
      throw new Error(`Symlink segment blocked: "${rawRelPath}" contains symbolic link "${seg}".`);
    }
  }

  const finalReal = await realpath(current);
  if (finalReal !== canonicalRoot && !finalReal.startsWith(canonicalRoot + path.sep)) {
    throw new Error(`Path escape blocked: "${rawRelPath}" resolved outside workspace root.`);
  }
  return { absPath: finalReal, relPosix };
}

/**
 * Scans workspace scripts/manifests for static relative path references so referenced artifacts
 * are automatically marked `protected` and refused by `stage_for_cleanup`.
 */
async function collectWorkspaceData(workspaceRoot: string): Promise<WorkspaceAuditReport> {
  const canonicalRoot = await realpath(path.resolve(workspaceRoot));
  const files: Array<{ rel: string; abs: string; bytes: number }> = [];
  const skippedSymlinks: string[] = [];

  async function walk(dirAbs: string, prefix: string): Promise<void> {
    const dirents = await readdir(dirAbs, { withFileTypes: true });
    for (const d of dirents) {
      const rel = prefix ? `${prefix}/${d.name}` : d.name;
      if (d.name === ".git" || d.name === "_to-clean") continue;
      const abs = path.join(dirAbs, d.name);
      const st = await lstat(abs);
      if (st.isSymbolicLink()) {
        skippedSymlinks.push(rel);
        continue;
      }
      if (st.isDirectory()) {
        await walk(abs, rel);
      } else if (st.isFile()) {
        files.push({ rel, abs, bytes: st.size });
      }
    }
  }

  await walk(canonicalRoot, "");

  // Collect static path references from source/script/config files
  const referencedSet = new Set<string>();
  const refRegex = /(?:\.\/)?([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)/g;
  for (const f of files) {
    const ext = path.extname(f.rel).toLowerCase();
    if (!SCAN_TEXT_EXTS.has(ext) || f.bytes > 256 * 1024) continue;
    const text = await readFile(f.abs, "utf8");
    let m: RegExpExecArray | null;
    while ((m = refRegex.exec(text)) !== null) {
      const candidate = m[1];
      if (candidate) referencedSet.add(candidate);
    }
  }

  const entries: AuditedEntry[] = files
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
    .map((f) => {
      const top = f.rel.split("/")[0] ?? "";
      const ext = path.extname(f.rel).toLowerCase();
      if (PROTECTED_TOP_LEVEL.has(top) || PROTECTED_TOP_LEVEL.has(f.rel)) {
        return {
          path: f.rel,
          bytes: f.bytes,
          category: "protected",
          reason: "Active source or manifest path",
        };
      }
      if (referencedSet.has(f.rel)) {
        return {
          path: f.rel,
          bytes: f.bytes,
          category: "protected",
          reason: "Referenced by workspace script/source file",
        };
      }
      if (GREEN_EXTS.has(ext) || GREEN_DIRS.has(top)) {
        return {
          path: f.rel,
          bytes: f.bytes,
          category: "green",
          reason: "Unreferenced temporary/cache artifact",
        };
      }
      return {
        path: f.rel,
        bytes: f.bytes,
        category: "yellow",
        reason: "Unreferenced non-source file (manual review recommended)",
      };
    });

  return {
    workspaceRoot: canonicalRoot,
    entries,
    skippedSymlinks: skippedSymlinks.sort(),
    referencedPaths: [...referencedSet].sort(),
  };
}

/**
 * Creates the server-side hygiene tools (`audit_workspace` + `stage_for_cleanup`) backed by real disk I/O
 * and persistent idempotency storage.
 */
export function createWorkspaceHygieneTools(opts: {
  readonly workspaceRoot: string;
  readonly stateDir: string;
}): RegisteredTool[] {
  const checkpointStore = new FileCheckpointStore(opts.stateDir);
  const serverSessionId = "mcp-hygiene-idempotency";

  const auditTool: RegisteredTool = {
    definition: {
      name: "audit_workspace",
      description:
        "Read-only workspace hygiene audit. Classifies files into green (safe cache), yellow (review), and protected (source or script-referenced). Skips symlinks.",
      parameters: {
        type: "object",
        properties: {},
      },
      sideEffect: "read_only",
    },
    async execute() {
      const report = await collectWorkspaceData(opts.workspaceRoot);
      return { output: JSON.stringify(report, null, 2) };
    },
  };

  const stageTool: RegisteredTool = {
    definition: {
      name: "stage_for_cleanup",
      description:
        "Safely quarantine an approved unreferenced workspace file by moving it into _to-clean/<path>. Never deletes files and refuses protected/referenced/symlink paths.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Workspace-relative file path to move into _to-clean/",
          },
        },
        required: ["path"],
      },
      sideEffect: "irreversible",
    },
    async execute(args) {
      const rawPath = String(args.path ?? "");
      const canonicalRoot = await realpath(path.resolve(opts.workspaceRoot));
      const relPosix = normalizeRelPosix(rawPath);

      const top = relPosix.split("/")[0] ?? "";
      if (!relPosix || top === ".git" || top === "_to-clean" || top === "src") {
        return {
          output: `[PROTECTED_PATH_REFUSED] "${rawPath}" is a protected workspace path.`,
          isError: true,
        };
      }

      // Check persisted idempotency cache FIRST so crash-retries after rename succeed cleanly.
      const existingCp: SessionCheckpoint = (await checkpointStore.load(serverSessionId)) ?? {
        sessionId: serverSessionId,
        status: "running",
        messages: [],
        completedEffects: {},
        updatedAt: new Date().toISOString(),
      };
      const idempotencyKey = `stage:${relPosix}`;
      if (existingCp.completedEffects[idempotencyKey]) {
        const cached = await executeIdempotentEffect(
          checkpointStore,
          existingCp,
          idempotencyKey,
          async () => {
            throw new Error("Cached stage effect should not re-execute.");
          }
        );
        return cached.result;
      }

      // Fresh execution: verify no-symlink containment + audit classification before moving.
      let absPath: string;
      try {
        const resolved = await resolveNoSymlinkPath(canonicalRoot, relPosix);
        absPath = resolved.absPath;
      } catch (err) {
        return {
          output: `[SAFETY_GATE_BLOCKED] ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }

      const report = await collectWorkspaceData(canonicalRoot);
      const entry = report.entries.find((e) => e.path === relPosix);
      if (!entry) {
        return {
          output: `[NOT_STAGEABLE] "${relPosix}" is not an auditable regular file.`,
          isError: true,
        };
      }
      if (entry.category === "protected") {
        return {
          output: `[PROTECTED_PATH_REFUSED] "${relPosix}" cannot be staged (${entry.reason}).`,
          isError: true,
        };
      }

      const execOut = await executeIdempotentEffect(
        checkpointStore,
        existingCp,
        idempotencyKey,
        async () => {
          const stagingRoot = path.join(canonicalRoot, "_to-clean");
          await mkdir(stagingRoot, { recursive: true });
          const stagingStat = await lstat(stagingRoot);
          if (stagingStat.isSymbolicLink() || !stagingStat.isDirectory()) {
            throw new Error("Refusing to stage into non-directory or symlinked _to-clean root.");
          }
          const destPath = path.join(stagingRoot, relPosix);
          const destParent = path.dirname(destPath);
          await mkdir(destParent, { recursive: true });
          // Verify no symlink exists along any parent segment inside _to-clean
          const stagingReal = await realpath(stagingRoot);
          const parentReal = await realpath(destParent);
          if (parentReal !== stagingReal && !parentReal.startsWith(stagingReal + path.sep)) {
            throw new Error("Symlink escape blocked inside _to-clean staging directory.");
          }
          // Refuse to silently overwrite an already-staged artifact
          let destExists = false;
          try {
            await lstat(destPath);
            destExists = true;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
          }
          if (destExists) {
            throw new Error(`Staging destination already exists: _to-clean/${relPosix}`);
          }
          await rename(absPath, destPath);
          return {
            output: JSON.stringify({
              staged: true,
              from: relPosix,
              to: `_to-clean/${relPosix}`,
              bytes: entry.bytes,
            }),
          };
        }
      );

      return execOut.result;
    },
  };

  return [auditTool, stageTool];
}

export interface LocalHygieneLabResult {
  readonly serverAPort: number;
  readonly serverBPort: number;
  readonly discoveredVersion: string;
  readonly skippedSymlinks: readonly string[];
  readonly protectedRefused: boolean;
  readonly firstStopReason: string;
  readonly secondStopReason: string;
  readonly stagedFileExists: boolean;
  readonly originalStaleRemoved: boolean;
  readonly protectedFileIntact: boolean;
  readonly replayReturnedStaged: boolean;
  readonly storedEvents: number;
}

/**
 * Runs the full zero-mock local HTTP MCP lab with a real server shutdown + restart in between.
 */
export async function runLocalHygieneMcpDemo(): Promise<LocalHygieneLabResult> {
  const baseDir = await mkdtemp(path.join(os.tmpdir(), "hygiene-mcp-lab-"));
  const workspaceDir = path.join(baseDir, "workspace");
  const stateDir = path.join(baseDir, "state");
  const outsideFile = path.join(baseDir, "outside-secret.txt");

  try {
    await mkdir(path.join(workspaceDir, "src"), { recursive: true });
    await mkdir(path.join(workspaceDir, "assets"), { recursive: true });
    await mkdir(path.join(workspaceDir, "cache"), { recursive: true });
    await mkdir(stateDir, { recursive: true });

    await writeFile(outsideFile, "DO_NOT_TOUCH_HOST_SECRET\n", "utf8");
    await writeFile(
      path.join(workspaceDir, "src", "index.mjs"),
      'export const activeLog = "./assets/needed.log";\n',
      "utf8"
    );
    await writeFile(path.join(workspaceDir, "assets", "needed.log"), "active-runtime-log\n", "utf8");
    await writeFile(path.join(workspaceDir, "cache", "stale-build.tmp"), "x".repeat(2048), "utf8");
    await symlink(outsideFile, path.join(workspaceDir, "outside-link.tmp"));

    const sessionId = "hygiene-lab-session";
    const trustedSideEffects: Record<string, ToolDefinition["sideEffect"]> = {
      audit_workspace: "read_only",
      stage_for_cleanup: "irreversible",
    };

    // ================= SERVER A (Phase 1: Audit + Pause on Approval) =================
    const serverA = await startMcpHttpServer({
      serverName: "local-workspace-hygiene",
      serverVersion: "1.0.0",
      tools: createWorkspaceHygieneTools({ workspaceRoot: workspaceDir, stateDir }),
    });

    let capturedBlockedCall: ToolCall | undefined;
    let skippedSymlinks: readonly string[] = [];
    let protectedRefused = false;
    let discoveredVersion = "";
    let firstStopReason = "";
    const pinRegistry = new ToolPinRegistry();

    try {
      const clientA = new StatelessMcpHttpClient(serverA.url);
      const discovery = await clientA.discover();
      discoveredVersion = discovery.supportedVersions[0] ?? "";

      const remoteDescriptorsA = await clientA.listTools();
      const remoteToolsA = remoteDescriptorsA.map((d) =>
        createMcpRemoteTool(clientA, d, trustedSideEffects[d.name])
      );
      pinRegistry.pinAll(
        remoteToolsA.map((t) => t.definition),
        { serverId: "local-hygiene" }
      );

      // Defense-in-depth proof: direct HTTP attempt on script-referenced file is refused by server.
      const refusedRes = await clientA.callTool("stage_for_cleanup", { path: "assets/needed.log" });
      protectedRefused = refusedRes.isError && refusedRes.output.includes("PROTECTED_PATH_REFUSED");

      const storeA = new FileCheckpointStore(stateDir);
      const eventStoreA = new JsonlEventStore(stateDir);
      const busA = new EventBus();
      busA.subscribe(async (ev) => {
        await eventStoreA.append(ev);
        if (ev.type === "tool_call_blocked" && ev.requiresApproval) {
          capturedBlockedCall = ev.toolCall;
        }
        if (ev.type === "tool_call_completed" && ev.toolCall.name === "audit_workspace") {
          const parsed = JSON.parse(ev.result.output) as WorkspaceAuditReport;
          skippedSymlinks = parsed.skippedSymlinks;
        }
      });

      const initialMessages = [
        {
          role: "user" as const,
          content: "Audit this workspace and stage safe green cache artifacts into _to-clean/.",
        },
      ];
      await storeA.save({
        sessionId,
        status: "running",
        messages: initialMessages,
        completedEffects: {},
        updatedAt: new Date().toISOString(),
      });

      const phase1Provider = new ScriptedModelProvider([
        {
          finishReason: "tool_calls",
          usage: { inputTokens: 300, outputTokens: 25 },
          message: {
            role: "assistant",
            content: "Running read-only workspace hygiene audit first.",
            toolCalls: [{ id: "tc-audit", name: "audit_workspace", arguments: {} }],
          },
        },
        {
          finishReason: "tool_calls",
          usage: { inputTokens: 450, outputTokens: 30 },
          message: {
            role: "assistant",
            content: "Found unreferenced green artifact cache/stale-build.tmp. Requesting staging approval.",
            toolCalls: [
              {
                id: "tc-stage",
                name: "stage_for_cleanup",
                arguments: { path: "cache/stale-build.tmp" },
              },
            ],
          },
        },
      ]);

      const run1 = await runAgentLoop(initialMessages, {
        sessionId,
        model: "hygiene-lab-v1",
        systemPrompt: "Always audit read-only first; never delete files directly.",
        provider: phase1Provider,
        tools: remoteToolsA,
        eventBus: busA,
        hooks: createPolicyHook({ toolDefinitions: remoteToolsA.map((t) => t.definition) }),
      });
      firstStopReason = run1.stopReason;

      if (!capturedBlockedCall) {
        throw new Error("Expected Phase 1 to pause on stage_for_cleanup approval.");
      }

      await storeA.save({
        sessionId,
        status: "waiting_human_approval",
        messages: run1.messages.slice(0, -1),
        completedEffects: {},
        pendingToolCall: capturedBlockedCall,
        pendingReason: run1.errorMessage,
        updatedAt: new Date().toISOString(),
      });
    } finally {
      // Shut down Server A completely before starting Phase 2.
      await serverA.close();
    }

    // ================= SERVER B (Fresh Process / New Port Restart + Resume) =================
    const serverB = await startMcpHttpServer({
      serverName: "local-workspace-hygiene",
      serverVersion: "1.0.0",
      tools: createWorkspaceHygieneTools({ workspaceRoot: workspaceDir, stateDir }),
    });

    try {
      const clientB = new StatelessMcpHttpClient(serverB.url);
      const remoteDescriptorsB = await clientB.listTools();
      const remoteToolsB = remoteDescriptorsB.map((d) =>
        createMcpRemoteTool(clientB, d, trustedSideEffects[d.name])
      );

      // Verify MCP tool schemas did not change (Rug Pull defense) across restart.
      const pinCheck = pinRegistry.verify(
        remoteToolsB.map((t) => t.definition),
        "local-hygiene"
      );
      if (!pinCheck.ok) {
        throw new Error(`MCP tool pin mismatch after restart: ${JSON.stringify(pinCheck.violations)}`);
      }

      const storeB = new FileCheckpointStore(stateDir);
      const eventStoreB = new JsonlEventStore(stateDir);
      const loaded = await storeB.load(sessionId);
      if (!loaded?.pendingToolCall) {
        throw new Error("Reloaded checkpoint missing pendingToolCall.");
      }

      const grant = createApprovalGrant({
        sessionId,
        callId: loaded.pendingToolCall.id,
        toolName: loaded.pendingToolCall.name,
        arguments: loaded.pendingToolCall.arguments,
        approvedBy: "workspace-owner",
      });

      const busB = new EventBus();
      busB.subscribe(async (ev) => {
        await eventStoreB.append(ev);
      });

      const phase2Provider = new ScriptedModelProvider([
        {
          finishReason: "tool_calls",
          usage: { inputTokens: 480, outputTokens: 25 },
          message: {
            role: "assistant",
            content: "Human approved. Staging cache/stale-build.tmp into _to-clean/.",
            toolCalls: [loaded.pendingToolCall],
          },
        },
        {
          finishReason: "stop",
          usage: { inputTokens: 540, outputTokens: 30 },
          message: {
            role: "assistant",
            content: "Staged cache/stale-build.tmp into _to-clean/cache/stale-build.tmp. Protected files untouched.",
          },
        },
      ]);

      const run2 = await runAgentLoop(loaded.messages, {
        sessionId,
        model: "hygiene-lab-v1",
        systemPrompt: "Always audit read-only first; never delete files directly.",
        provider: phase2Provider,
        tools: remoteToolsB,
        eventBus: busB,
        hooks: createPolicyHook({
          toolDefinitions: remoteToolsB.map((t) => t.definition),
          approvalGrants: [grant],
        }),
      });

      if (run2.stopReason !== "completed") {
        throw new Error(`Expected Phase 2 to complete, got ${run2.stopReason}`);
      }

      // Replay the exact same stage HTTP call to verify idempotent crash-retry safety.
      const replayRes = await clientB.callTool("stage_for_cleanup", {
        path: "cache/stale-build.tmp",
      });
      const replayReturnedStaged =
        !replayRes.isError && replayRes.output.includes('"staged":true');

      await storeB.save({
        ...loaded,
        status: "completed",
        messages: run2.messages,
        pendingToolCall: undefined,
        pendingReason: undefined,
        updatedAt: new Date().toISOString(),
      });

      const exists = async (p: string): Promise<boolean> => {
        try {
          await lstat(p);
          return true;
        } catch {
          return false;
        }
      };

      const stagedFileExists = await exists(
        path.join(workspaceDir, "_to-clean", "cache", "stale-build.tmp")
      );
      const originalStaleRemoved = !(await exists(
        path.join(workspaceDir, "cache", "stale-build.tmp")
      ));
      const protectedFileIntact = await exists(
        path.join(workspaceDir, "assets", "needed.log")
      );
      const allEvents = await eventStoreB.readAll(sessionId);

      return {
        serverAPort: serverA.port,
        serverBPort: serverB.port,
        discoveredVersion,
        skippedSymlinks,
        protectedRefused,
        firstStopReason,
        secondStopReason: run2.stopReason,
        stagedFileExists,
        originalStaleRemoved,
        protectedFileIntact,
        replayReturnedStaged,
        storedEvents: allEvents.length,
      };
    } finally {
      await serverB.close();
    }
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = await runLocalHygieneMcpDemo();
  console.log(JSON.stringify(out, null, 2));
}
