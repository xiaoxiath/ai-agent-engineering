/**
 * Zero-Mock Local Infrastructure Lab: Safe Workspace Hygiene over Real HTTP MCP (Appendix A / Ch04 / Ch08 / Ch12).
 *
 * Demonstrates real local infrastructure with zero network/filesystem/HTTP mocks:
 * 1. Real loopback HTTP MCP 2026-07-28 server (`node:http` on `127.0.0.1`) exposing:
 *    - `audit_workspace` (read-only): walks disk with `lstat`, skips symlinks, scans scripts &
 *      manifests for multi-segment, root-level (`./report.log`), and space-containing quoted static
 *      references, and classifies artifacts into green / yellow / protected.
 *    - `stage_for_cleanup` (irreversible, HITL-gated): NEVER calls `rm`; enforces 3 defense-in-depth
 *      safety gates:
 *        (a) segment-by-segment `lstat` no-symlink validation on BOTH source and `_to-clean/`
 *            BEFORE creating any staging subdirectory, plus atomic no-clobber `link`+`unlink`;
 *        (b) static-reference & protected-path refusal;
 *        (c) workspace-scoped write-ahead intent + `operationId`-bound idempotent recovery with
 *            cross-instance/cross-process lock serialization so crashes before `link()`, between
 *            `link()` and `unlink()`, or before receipt persistence all reconcile cleanly while
 *            refusing mutated source files (`[INTENT_SOURCE_MISMATCH]`) and path conflicts.
 * 2. Real cross-restart persistence:
 *    - Phase 1 audits over real HTTP to Server A, attempts `stage_for_cleanup`, pauses on
 *      `interrupted_for_approval`, and atomically saves checkpoint + JSONL events to disk.
 *    - Server A is completely shut down; a new in-process HTTP MCP Server B starts with fresh
 *      `FileCheckpointStore` & `JsonlEventStore` instances (real OS child-process restart is
 *      separately verified in `tests/zero-mock-mcp-lab.test.ts`).
 *    - Phase 2 verifies MCP tool SHA-256 pins against Server B, mints a bound single-use
 *      `ApprovalGrant`, resumes `runAgentLoop` over real HTTP, verifies physical move into
 *      `_to-clean/` while referenced files stay untouched, and confirms idempotent HTTP replay.
 */

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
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

export interface ServerApprovalRequest {
  readonly workspaceRoot: string;
  readonly path: string;
  readonly operationId: string;
  readonly approvalToken?: string;
}

export interface WorkspaceHygieneToolsOptions {
  readonly workspaceRoot: string;
  readonly stateDir: string;
  /** Default true for in-process demo; set false for read-only CLI mode. */
  readonly enableStaging?: boolean;
  /** Optional server-side approval verifier (REQUIRED when exposing staging over standalone CLI). */
  readonly verifyServerApproval?: (req: ServerApprovalRequest) => Promise<boolean> | boolean;
}

interface PendingStageIntent {
  readonly kind: "pending_stage_intent";
  readonly workspaceRoot: string;
  readonly operationId: string;
  readonly relPosix: string;
  readonly sourceSha256: string;
  readonly bytes: number;
  readonly destRel: string;
  /** Hash of the verified approval token (when server approval was required) so retries authenticate safely. */
  readonly approvalTokenHash?: string;
}

interface CompletedStageReceipt {
  readonly kind: "completed_stage_receipt";
  readonly workspaceRoot: string;
  readonly operationId: string;
  readonly relPosix: string;
  readonly staged: true;
  readonly from: string;
  readonly to: string;
  readonly bytes: number;
  readonly recovered?: boolean;
}

const PROTECTED_TOP_LEVEL = new Set([
  ".git",
  "_to-clean",
  "src",
  "package.json",
  "package-lock.json",
  "AGENTS.md",
]);
const SCAN_TEXT_EXTS = new Set([".mjs", ".js", ".ts", ".json", ".sh", ".md", ".yaml", ".yml"]);
const GREEN_DIRS = new Set(["cache", ".cache", "dist", "tmp"]);

/** Module-level mutex map serializing multiple in-process instances sharing `(stateDir, key)`. */
const inProcessLocks = new Map<string, Promise<void>>();

function normalizeRelPosix(relPath: string): string {
  const raw = relPath.trim().replaceAll("\\", "/").replace(/\/+$/, "");
  return raw.replace(/^\.\//, "");
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function safeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function workspaceSessionId(canonicalRoot: string): string {
  return `mcp-hygiene:${sha256Hex(canonicalRoot).slice(0, 24)}`;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

interface LockFilePayload {
  readonly pid: number;
  readonly token: string;
}

function parseLockPayload(raw: string): LockFilePayload | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<LockFilePayload>;
    if (
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.token === "string" &&
      parsed.token.length > 0
    ) {
      return { pid: parsed.pid, token: parsed.token };
    }
  } catch {
    // Fall through to check legacy plain-PID lock format (`"<pid>\n"`)
  }
  const legacyMatch = /^\s*(\d+)\s*$/.exec(raw);
  if (legacyMatch) {
    const pid = Number(legacyMatch[1]);
    if (Number.isSafeInteger(pid) && pid > 0) {
      return { pid, token: "" };
    }
  }
  return undefined;
}

async function tryAtomicLinkCreate(
  dir: string,
  targetPath: string,
  content: string
): Promise<boolean> {
  const tmpPath = path.join(dir, `.tmp-lock-${process.pid}-${randomUUID()}`);
  await writeFile(tmpPath, content, { encoding: "utf8", flag: "wx" });
  try {
    await link(tmpPath, targetPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    throw err;
  } finally {
    await unlink(tmpPath).catch(() => {});
  }
}

/**
 * Serializes mutations across BOTH multiple in-process tool instances AND separate OS processes
 * sharing the same `(stateDir, lockName)` via:
 * 1. An in-process FIFO queue (always released in `finally` even if `mkdir(lockDir)` fails);
 * 2. Outer 2-scan Lamport Bakery lock directory (`.lockdir-<hash>`), where every process ONLY
 *    creates/deletes its own UUID-suffixed files so same-version dead-ticket cleanup is race-free;
 * 3. Inner legacy `.lock-<hash>` sentinel published by the sole Bakery winner (with live-PID check
 *    and 5s heartbeat) so mixed-version processes sharing `stateDir` are ALSO mutually excluded.
 */
export async function withDurableFileLock<T>(
  stateDir: string,
  lockName: string,
  fn: () => Promise<T>,
  timeoutMs = 15_000
): Promise<T> {
  await mkdir(path.resolve(stateDir), { recursive: true });
  const canonicalStateDir = await realpath(path.resolve(stateDir));
  const memKey = `${canonicalStateDir}\0${lockName}`;
  const prev = inProcessLocks.get(memKey) ?? Promise.resolve();
  let releaseMem!: () => void;
  const current = new Promise<void>((r) => {
    releaseMem = r;
  });
  const chained = prev.then(() => current);
  inProcessLocks.set(memKey, chained);

  let choosingPath: string | undefined;
  let choosingCreated = false;
  let ticketPath: string | undefined;
  let legacyLockPath: string | undefined;
  let legacyPayload: string | undefined;
  let legacyLockAcquired = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  try {
    await prev;
    const lockHash = sha256Hex(lockName).slice(0, 20);
    const lockDir = path.join(canonicalStateDir, `.lockdir-${lockHash}`);
    legacyLockPath = path.join(canonicalStateDir, `.lock-${lockHash}`);
    await mkdir(lockDir, { recursive: true });

    const token = randomUUID().replaceAll("-", "");
    const pidStr = String(process.pid).padStart(10, "0");
    const myChoosingName = `choosing.${pidStr}.${token}`;
    choosingPath = path.join(lockDir, myChoosingName);

    // Phase 1: announce choosing, compute strictly greater sequence number, publish ticket, clear choosing.
    await writeFile(choosingPath, "", { encoding: "utf8", flag: "wx" });
    choosingCreated = true;

    const initialEntries = await readdir(lockDir);
    let maxSeq = 0;
    for (const entry of initialEntries) {
      const m = /^ticket\.(\d+)\.(\d+)\.[0-9a-f]+$/.exec(entry);
      if (m) {
        const seq = Number(m[1]);
        if (Number.isSafeInteger(seq) && seq > maxSeq) {
          maxSeq = seq;
        }
      }
    }

    const mySeq = maxSeq + 1;
    const myTicketName = `ticket.${String(mySeq).padStart(12, "0")}.${pidStr}.${token}`;
    ticketPath = path.join(lockDir, myTicketName);
    await writeFile(ticketPath, "", { encoding: "utf8", flag: "wx" });
    await unlink(choosingPath);
    choosingCreated = false;

    const scanBlocking = async (entries: readonly string[]): Promise<boolean> => {
      for (const entry of entries) {
        if (entry === myTicketName) continue;
        const cm = /^choosing\.(\d+)\.[0-9a-f]+$/.exec(entry);
        if (cm) {
          const otherPid = Number(cm[1]);
          if (isPidAlive(otherPid)) return true;
          // Dead process's unique UUID file: safe to unlink with zero race against live processes.
          await unlink(path.join(lockDir, entry)).catch(() => {});
          continue;
        }
        const tm = /^ticket\.(\d+)\.(\d+)\.([0-9a-f]+)$/.exec(entry);
        if (tm) {
          const otherSeq = Number(tm[1]);
          const otherPid = Number(tm[2]);
          const otherToken = tm[3]!;
          const isSmaller =
            otherSeq < mySeq ||
            (otherSeq === mySeq &&
              (otherPid < process.pid || (otherPid === process.pid && otherToken < token)));
          if (isSmaller) {
            if (isPidAlive(otherPid)) return true;
            await unlink(path.join(lockDir, entry)).catch(() => {});
          }
        }
      }
      return false;
    };

    // Phase 2: 2-scan Bakery wait (two consecutive scans close the POSIX concurrent-readdir window).
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const blocked1 = await scanBlocking(await readdir(lockDir));
      if (!blocked1) {
        const blocked2 = await scanBlocking(await readdir(lockDir));
        if (!blocked2) {
          break;
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for durable state lock: ${lockDir}`);
      }
      await new Promise((r) => setTimeout(r, 15));
    }

    // Phase 3: Sole Bakery winner acquires legacy `.lock-<hash>` sentinel for mixed-version mutex.
    legacyPayload = JSON.stringify({ pid: process.pid, token });
    while (true) {
      if (await tryAtomicLinkCreate(canonicalStateDir, legacyLockPath, legacyPayload)) {
        legacyLockAcquired = true;
        break;
      }
      let reclaimedLegacy = false;
      try {
        const [st, raw] = await Promise.all([
          lstat(legacyLockPath),
          readFile(legacyLockPath, "utf8"),
        ]);
        const meta = parseLockPayload(raw);
        const shouldReclaim = meta ? !isPidAlive(meta.pid) : Date.now() - st.mtimeMs > 30_000;
        if (shouldReclaim) {
          const recheck = await readFile(legacyLockPath, "utf8").catch(() => undefined);
          if (recheck === raw) {
            await unlink(legacyLockPath).catch(() => {});
            reclaimedLegacy = true;
          }
        }
      } catch {
        // Legacy lock disappeared concurrently; re-check deadline and retry
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for durable state lock: ${legacyLockPath}`);
      }
      if (!reclaimedLegacy) {
        await new Promise((r) => setTimeout(r, 15));
      }
    }

    const activeLegacyPath = legacyLockPath;
    heartbeat = setInterval(() => {
      const now = new Date();
      void utimes(activeLegacyPath, now, now).catch(() => {});
    }, 5_000);
    heartbeat.unref?.();

    return await fn();
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    if (legacyLockAcquired && legacyLockPath && legacyPayload) {
      const onDisk = await readFile(legacyLockPath, "utf8").catch(() => undefined);
      if (onDisk === legacyPayload) {
        await unlink(legacyLockPath).catch(() => {});
      }
    }
    if (choosingCreated && choosingPath) {
      await unlink(choosingPath).catch(() => {});
    }
    if (ticketPath) {
      await unlink(ticketPath).catch(() => {});
    }
    releaseMem();
    if (inProcessLocks.get(memKey) === chained) {
      inProcessLocks.delete(memKey);
    }
  }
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
 * Walks `_to-clean` and every parent segment of `relPosix` with `lstat` BEFORE creating any
 * subdirectory, guaranteeing a pre-existing symlink inside `_to-clean` can NEVER cause a
 * directory to be created outside the workspace.
 */
async function ensureSafeStagingParent(
  canonicalRoot: string,
  relPosix: string
): Promise<{ destPath: string; destRel: string }> {
  const relSegments = relPosix.split("/");
  const parentSegments = relSegments.slice(0, -1);
  const fileName = relSegments.at(-1)!;

  let current = canonicalRoot;
  for (const seg of ["_to-clean", ...parentSegments]) {
    current = path.join(current, seg);
    let st;
    try {
      st = await lstat(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        await mkdir(current);
        st = await lstat(current);
      } else {
        throw err;
      }
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Symlink or non-directory staging segment blocked: "${seg}".`);
    }
    const segReal = await realpath(current);
    if (segReal !== canonicalRoot && !segReal.startsWith(canonicalRoot + path.sep)) {
      throw new Error(`Staging path escape blocked at segment "${seg}".`);
    }
  }

  const destPath = path.join(current, fileName);
  try {
    await lstat(destPath);
    throw new Error(`Staging destination already exists: _to-clean/${relPosix}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  return { destPath, destRel: `_to-clean/${relPosix}` };
}

/**
 * Resolves ALL matching workspace files for a static path token discovered inside `sourceFileRel`
 * (relative to BOTH `sourceFileRel`'s directory AND the workspace root, since scripts like
 * `scripts/start.sh` running `cat ./report.log` from repo root resolve `./report.log` at root).
 */
function resolveStaticCandidates(
  sourceFileRel: string,
  rawToken: string,
  fileSet: ReadonlySet<string>
): string[] {
  const cleaned = rawToken.trim().replaceAll("\\", "/");
  if (!cleaned || cleaned.startsWith("/") || cleaned.includes("://")) return [];

  const sourceDir = path.posix.dirname(sourceFileRel);
  const candidates = new Set<string>();

  if (cleaned.startsWith("./") || cleaned.startsWith("../")) {
    const relToSource = path.posix.normalize(
      sourceDir === "." ? cleaned : path.posix.join(sourceDir, cleaned)
    );
    if (!relToSource.startsWith("..")) candidates.add(relToSource);
    const relToRoot = path.posix.normalize(cleaned.replace(/^\.\//, ""));
    if (!relToRoot.startsWith("..")) candidates.add(relToRoot);
  } else {
    const norm = path.posix.normalize(cleaned);
    if (!norm.startsWith("..")) candidates.add(norm);
    if (sourceDir !== ".") {
      const fromDir = path.posix.normalize(path.posix.join(sourceDir, norm));
      if (!fromDir.startsWith("..")) candidates.add(fromDir);
    }
  }

  const matched: string[] = [];
  for (const c of candidates) {
    if (fileSet.has(c)) matched.push(c);
  }
  return matched;
}

/**
 * Scans workspace scripts/manifests for static relative path references so referenced artifacts
 * (nested, root-level `./report.log`, AND quoted paths with spaces) are marked `protected`.
 */
export async function collectWorkspaceData(workspaceRoot: string): Promise<WorkspaceAuditReport> {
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
  const fileSet = new Set(files.map((f) => f.rel));

  // Collect static path references from source/script/config files:
  // 1) Explicit relative paths (`./report.log`, `../foo.txt`, `./assets/needed.log`)
  // 2) Multi-segment paths (`assets/needed.log`)
  // 3) Bare filename tokens (`cat report.log`)
  // 4) Delimiter-matched quoted strings (supporting spaces and nested quotes like `"./yesterday's report.log"`)
  const referencedSet = new Set<string>();
  const explicitRelRe = /(?:^|[\s"'`(=:])((?:\.\.?\/)+[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)/g;
  const multiSegRe = /(?:^|[\s"'`(=:])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)/g;
  const filenameTokenRe = /(?:^|[\s"'`(=:])([A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+)(?=$|[\s"'`),;:])/g;
  const doubleQuotedRe = /"([^"\r\n]{1,200})"/g;
  const singleQuotedRe = /'([^'\r\n]{1,200})'/g;
  const backtickQuotedRe = /`([^`\r\n]{1,200})`/g;

  for (const f of files) {
    const ext = path.extname(f.rel).toLowerCase();
    if (!SCAN_TEXT_EXTS.has(ext) || f.bytes > 256 * 1024) continue;
    const text = await readFile(f.abs, "utf8");
    for (const re of [
      explicitRelRe,
      multiSegRe,
      filenameTokenRe,
      doubleQuotedRe,
      singleQuotedRe,
      backtickQuotedRe,
    ]) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        const token = m[1];
        if (!token) continue;
        for (const resolved of resolveStaticCandidates(f.rel, token, fileSet)) {
          if (resolved !== f.rel) {
            referencedSet.add(resolved);
          }
        }
      }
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
      // Only artifacts inside known cache directories OR unreferenced .tmp/.bak files are `green`;
      // root-level ambiguous `.log` or unknown files go to `yellow` for human review.
      const isInGreenDir = GREEN_DIRS.has(top);
      const isUnambiguousTempExt = ext === ".tmp" || ext === ".bak";
      if (isInGreenDir) {
        return {
          path: f.rel,
          bytes: f.bytes,
          category: "green",
          reason: "Unreferenced temporary/cache artifact",
        };
      }
      if (isUnambiguousTempExt) {
        return {
          path: f.rel,
          bytes: f.bytes,
          category: "green",
          reason: "Unreferenced temporary file",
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
 * Creates the server-side hygiene tools (`audit_workspace` + optional `stage_for_cleanup`) backed
 * by real disk I/O, workspace-scoped write-ahead intents, cross-instance/process lock serialization,
 * and `operationId`-bound idempotency.
 */
export function createWorkspaceHygieneTools(opts: WorkspaceHygieneToolsOptions): RegisteredTool[] {
  const checkpointStore = new FileCheckpointStore(opts.stateDir);
  const enableStaging = opts.enableStaging ?? true;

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

  if (!enableStaging) {
    return [auditTool];
  }

  const stageTool: RegisteredTool = {
    definition: {
      name: "stage_for_cleanup",
      description:
        "Safely quarantine an approved unreferenced workspace file by moving it into _to-clean/<path>. Never deletes files, requires a unique operationId per approved action, and refuses protected/referenced/symlink paths.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Workspace-relative file path to move into _to-clean/",
          },
          operationId: {
            type: "string",
            description:
              "Unique caller-assigned operation ID for this approved staging action (reused only for retries of this exact operation).",
          },
          approvalToken: {
            type: "string",
            description:
              "Optional server-side bound single-use approval token (required when server approval enforcement is active).",
          },
        },
        required: ["path", "operationId"],
      },
      sideEffect: "irreversible",
    },
    async execute(args) {
      const rawPath = String(args.path ?? "");
      const operationId = String(args.operationId ?? "").trim();
      const approvalToken =
        typeof args.approvalToken === "string" ? args.approvalToken : undefined;

      if (!operationId) {
        return {
          output: "[INVALID_OPERATION_ID] Non-empty operationId is required for idempotent staging.",
          isError: true,
        };
      }

      const canonicalRoot = await realpath(path.resolve(opts.workspaceRoot));
      const relPosix = normalizeRelPosix(rawPath);
      const top = relPosix.split("/")[0] ?? "";
      if (!relPosix || top === ".git" || top === "_to-clean" || top === "src") {
        return {
          output: `[PROTECTED_PATH_REFUSED] "${rawPath}" is a protected workspace path.`,
          isError: true,
        };
      }

      const sessId = workspaceSessionId(canonicalRoot);
      const receiptKey = `receipt:${operationId}`;
      const intentKey = `intent:${operationId}`;

      return withDurableFileLock(opts.stateDir, sessId, async () => {
        const existingCp: SessionCheckpoint = (await checkpointStore.load(sessId)) ?? {
          sessionId: sessId,
          status: "running",
          messages: [],
          completedEffects: {},
          updatedAt: new Date().toISOString(),
        };

        // 1. Check existing durable receipt for this exact `(workspaceRoot, operationId)`
        const cachedReceipt = existingCp.completedEffects[receiptKey];
        if (cachedReceipt) {
          const parsed = JSON.parse(cachedReceipt.output) as CompletedStageReceipt;
          if (parsed.relPosix !== relPosix || parsed.workspaceRoot !== canonicalRoot) {
            return {
              output: `[IDEMPOTENCY_CONFLICT] operationId "${operationId}" was already committed for "${parsed.relPosix}", not "${relPosix}".`,
              isError: true,
            };
          }
          return cachedReceipt;
        }

        // 2. Crash-recovery path when a write-ahead intent was already durably persisted.
        //    Handles ALL three post-intent crash windows cleanly without re-consuming CLI approval
        //    and without ever overwriting the intent or moving a replaced source file.
        const pendingRaw = existingCp.completedEffects[intentKey];
        if (pendingRaw) {
          const intent = JSON.parse(pendingRaw.output) as PendingStageIntent;
          if (intent.relPosix !== relPosix || intent.workspaceRoot !== canonicalRoot) {
            return {
              output: `[IDEMPOTENCY_CONFLICT] Pending operationId "${operationId}" belongs to "${intent.relPosix}", not "${relPosix}".`,
              isError: true,
            };
          }
          if (opts.verifyServerApproval) {
            const presentedHash = approvalToken ? sha256Hex(approvalToken) : "";
            if (!intent.approvalTokenHash || !presentedHash || !safeHexEqual(presentedHash, intent.approvalTokenHash)) {
              return {
                output: `[SERVER_APPROVAL_REQUIRED] Retry of pending operation "${operationId}" requires the original approvalToken.`,
                isError: true,
              };
            }
          }

          const expectedSrc = path.join(canonicalRoot, intent.relPosix);
          const expectedDest = path.join(canonicalRoot, "_to-clean", intent.relPosix);

          let srcStat: Awaited<ReturnType<typeof lstat>> | undefined;
          try {
            srcStat = await lstat(expectedSrc);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
          }
          let dstStat: Awaited<ReturnType<typeof lstat>> | undefined;
          try {
            dstStat = await lstat(expectedDest);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
          }

          const commitRecoveredReceipt = async () => {
            const recoveredReceipt: CompletedStageReceipt = {
              kind: "completed_stage_receipt",
              workspaceRoot: canonicalRoot,
              operationId,
              relPosix: intent.relPosix,
              staged: true,
              from: intent.relPosix,
              to: intent.destRel,
              bytes: intent.bytes,
              recovered: true,
            };
            const receiptResult = { output: JSON.stringify(recoveredReceipt) };
            await checkpointStore.save({
              ...existingCp,
              completedEffects: {
                ...existingCp.completedEffects,
                [receiptKey]: receiptResult,
              },
              updatedAt: new Date().toISOString(),
            });
            return receiptResult;
          };

          // Case 2a: Move finished (`!src && dst`), crash occurred before receipt persistence
          if (!srcStat && dstStat && !dstStat.isSymbolicLink() && dstStat.isFile()) {
            let safeDestAbs: string;
            try {
              safeDestAbs = (await resolveNoSymlinkPath(canonicalRoot, `_to-clean/${intent.relPosix}`)).absPath;
            } catch (err) {
              return {
                output: `[SAFETY_GATE_BLOCKED] ${err instanceof Error ? err.message : String(err)}`,
                isError: true,
              };
            }
            const dstHash = sha256Hex(await readFile(safeDestAbs));
            if (dstHash === intent.sourceSha256) {
              return commitRecoveredReceipt();
            }
            return {
              output: `[RECOVERY_STATE_MISMATCH] Staged destination hash does not match committed intent for "${intent.relPosix}".`,
              isError: true,
            };
          }

          // Case 2b: Crash occurred RIGHT between `link()` and `unlink()` (`src && dst` both exist)
          if (
            srcStat &&
            !srcStat.isSymbolicLink() &&
            srcStat.isFile() &&
            dstStat &&
            !dstStat.isSymbolicLink() &&
            dstStat.isFile()
          ) {
            let safeSrcAbs: string;
            let safeDestAbs: string;
            try {
              safeSrcAbs = (await resolveNoSymlinkPath(canonicalRoot, intent.relPosix)).absPath;
              safeDestAbs = (await resolveNoSymlinkPath(canonicalRoot, `_to-clean/${intent.relPosix}`)).absPath;
            } catch (err) {
              return {
                output: `[SAFETY_GATE_BLOCKED] ${err instanceof Error ? err.message : String(err)}`,
                isError: true,
              };
            }
            const srcHash = sha256Hex(await readFile(safeSrcAbs));
            const dstHash = sha256Hex(await readFile(safeDestAbs));
            if (srcHash === intent.sourceSha256 && dstHash === intent.sourceSha256) {
              await unlink(safeSrcAbs);
              return commitRecoveredReceipt();
            }
            return {
              output: `[RECOVERY_STATE_MISMATCH] Source/destination pair diverged from committed intent for "${intent.relPosix}".`,
              isError: true,
            };
          }

          // Case 2c: Crash occurred AFTER intent persistence and BEFORE `link()` (`src && !dst`)
          if (srcStat && !srcStat.isSymbolicLink() && srcStat.isFile() && !dstStat) {
            let absSrc: string;
            try {
              absSrc = (await resolveNoSymlinkPath(canonicalRoot, intent.relPosix)).absPath;
            } catch (err) {
              return {
                output: `[SAFETY_GATE_BLOCKED] ${err instanceof Error ? err.message : String(err)}`,
                isError: true,
              };
            }
            const currentHash = sha256Hex(await readFile(absSrc));
            if (currentHash !== intent.sourceSha256) {
              return {
                output: `[INTENT_SOURCE_MISMATCH] Source file "${intent.relPosix}" changed after intent "${operationId}" was recorded; refusing to move replaced content.`,
                isError: true,
              };
            }
            let destPath: string;
            try {
              destPath = (await ensureSafeStagingParent(canonicalRoot, intent.relPosix)).destPath;
            } catch (err) {
              return {
                output: `[SAFETY_GATE_BLOCKED] ${err instanceof Error ? err.message : String(err)}`,
                isError: true,
              };
            }
            await link(absSrc, destPath);
            await unlink(absSrc);
            return commitRecoveredReceipt();
          }

          return {
            output: `[RECOVERY_STATE_MISMATCH] Unable to reconcile pending intent "${operationId}" for "${intent.relPosix}".`,
            isError: true,
          };
        }

        // 3. Fresh execution: verify no-symlink source + audit classification BEFORE approval consumption or disk writes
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

        // 4. Server-side approval gate (fail-closed when configured, e.g., standalone CLI)
        if (opts.verifyServerApproval) {
          const allowed = await opts.verifyServerApproval({
            workspaceRoot: canonicalRoot,
            path: relPosix,
            operationId,
            approvalToken,
          });
          if (!allowed) {
            return {
              output: `[SERVER_APPROVAL_REQUIRED] Missing or invalid server-side bound approval grant for "${relPosix}" (op=${operationId}).`,
              isError: true,
            };
          }
        }

        // 5. Persist write-ahead intent BEFORE touching workspace files so crash recovery is possible
        //    and stateDir write failures abort BEFORE moving any file.
        const sourceBytes = await readFile(absPath);
        const intent: PendingStageIntent = {
          kind: "pending_stage_intent",
          workspaceRoot: canonicalRoot,
          operationId,
          relPosix,
          sourceSha256: sha256Hex(sourceBytes),
          bytes: entry.bytes,
          destRel: `_to-clean/${relPosix}`,
          approvalTokenHash:
            opts.verifyServerApproval && approvalToken ? sha256Hex(approvalToken) : undefined,
        };
        const cpWithIntent: SessionCheckpoint = {
          ...existingCp,
          completedEffects: {
            ...existingCp.completedEffects,
            [intentKey]: { output: JSON.stringify(intent) },
          },
          updatedAt: new Date().toISOString(),
        };
        await checkpointStore.save(cpWithIntent);

        // 6. Validate EVERY segment under `_to-clean/` before creating subdirectories, then atomic no-clobber move
        let destPath: string;
        let destRel: string;
        try {
          const safeDest = await ensureSafeStagingParent(canonicalRoot, relPosix);
          destPath = safeDest.destPath;
          destRel = safeDest.destRel;
        } catch (err) {
          return {
            output: `[SAFETY_GATE_BLOCKED] ${err instanceof Error ? err.message : String(err)}`,
            isError: true,
          };
        }

        // Atomic no-clobber move on same filesystem: `link()` fails with EEXIST if dest appeared concurrently.
        await link(absPath, destPath);
        await unlink(absPath);

        const receipt: CompletedStageReceipt = {
          kind: "completed_stage_receipt",
          workspaceRoot: canonicalRoot,
          operationId,
          relPosix,
          staged: true,
          from: relPosix,
          to: destRel,
          bytes: entry.bytes,
        };
        const receiptResult = { output: JSON.stringify(receipt) };
        await checkpointStore.save({
          ...cpWithIntent,
          completedEffects: {
            ...cpWithIntent.completedEffects,
            [receiptKey]: receiptResult,
          },
          updatedAt: new Date().toISOString(),
        });
        return receiptResult;
      });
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
 * Runs the full zero-mock local HTTP MCP lab with a real server shutdown + new in-process server restart.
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
    const stageOperationId = "op-stage-stale-build-001";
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
      const refusedRes = await clientA.callTool("stage_for_cleanup", {
        path: "assets/needed.log",
        operationId: "op-probe-protected",
      });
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
                arguments: { path: "cache/stale-build.tmp", operationId: stageOperationId },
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

    // ================= SERVER B (New In-Process Server Instance + Fresh Disk-Backed Stores) =================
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

      // Replay the exact same stage HTTP call (same operationId) to verify idempotent retry safety.
      const replayRes = await clientB.callTool("stage_for_cleanup", {
        path: "cache/stale-build.tmp",
        operationId: stageOperationId,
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

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const out = await runLocalHygieneMcpDemo();
  console.log(JSON.stringify(out, null, 2));
}
