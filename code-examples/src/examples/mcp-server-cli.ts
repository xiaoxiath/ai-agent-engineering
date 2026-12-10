/**
 * Standalone Local HTTP MCP Server CLI (MCP 2026-07-28, loopback-only, READ-ONLY by default).
 *
 * Security defaults:
 * - Binds strictly to `127.0.0.1`.
 * - Registers ONLY `audit_workspace` (read-only) unless `--enable-staging` AND
 *   `--approval-grants <file.json>` are BOTH explicitly supplied, enforcing server-side
 *   single-use approval grants bound to `(workspaceRoot, path, operationId, approvalToken)`.
 * - Isolates default `--state-dir` per canonical workspace hash.
 * - Rejects unknown flags and missing flag values with non-zero exit BEFORE touching disk.
 *
 * Usage:
 *   npm run mcp:server -- --workspace /path/to/dir --port 3877
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { startMcpHttpServer } from "../protocols/mcp-http-server.js";
import { FileCheckpointStore, type SessionCheckpoint } from "../runtime/durable-runner.js";
import {
  createWorkspaceHygieneTools,
  type ServerApprovalRequest,
} from "./local-hygiene-mcp-demo.js";

export interface CliConfig {
  readonly workspace: string;
  readonly port: number;
  readonly stateDir?: string;
  readonly enableStaging: boolean;
  readonly approvalGrantsPath?: string;
}

export interface BoundStagingGrant {
  readonly workspaceRoot: string;
  readonly path: string;
  readonly operationId: string;
  readonly approvalToken: string;
}

export function parseCliArgs(argv: readonly string[]): CliConfig {
  let workspace = process.cwd();
  let port = 3877;
  let stateDir: string | undefined;
  let enableStaging = false;
  let approvalGrantsPath: string | undefined;

  const takeValue = (flag: string, idx: number): string => {
    const next = argv[idx + 1];
    if (!next || next.startsWith("--")) {
      throw new Error(`Option "${flag}" requires a value.`);
    }
    return next;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--workspace") {
      workspace = path.resolve(takeValue(arg, i));
      i++;
    } else if (arg === "--port") {
      const raw = takeValue(arg, i);
      i++;
      const parsed = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid --port value: "${raw}" (expected integer 0–65535).`);
      }
      port = parsed;
    } else if (arg === "--state-dir") {
      stateDir = path.resolve(takeValue(arg, i));
      i++;
    } else if (arg === "--enable-staging") {
      enableStaging = true;
    } else if (arg === "--approval-grants") {
      approvalGrantsPath = path.resolve(takeValue(arg, i));
      i++;
    } else {
      throw new Error(`Unknown CLI option: "${arg}".`);
    }
  }

  if (enableStaging && !approvalGrantsPath) {
    throw new Error(
      "--enable-staging requires --approval-grants <file.json> for server-side single-use approval verification."
    );
  }
  if (!enableStaging && approvalGrantsPath) {
    throw new Error("--approval-grants requires --enable-staging.");
  }

  return { workspace, port, stateDir, enableStaging, approvalGrantsPath };
}

function safeTokenEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Verifies and atomically consumes a single-use server-side grant bound to
 * `(canonicalWorkspaceRoot, path, operationId, approvalToken)`.
 */
export function createFileBackedApprovalVerifier(
  grantsPath: string,
  stateDir: string
): (req: ServerApprovalRequest) => Promise<boolean> {
  const store = new FileCheckpointStore(stateDir);
  const consumedSessionId = "mcp-cli-consumed-grants";
  let grantMutex: Promise<void> = Promise.resolve();

  return async (req) => {
    const prev = grantMutex;
    let release!: () => void;
    grantMutex = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      if (!req.approvalToken) return false;
      const raw = await readFile(grantsPath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return false;

      const canonicalReqWs = await realpath(req.workspaceRoot);
      let matchedIndex = -1;
      for (let i = 0; i < parsed.length; i++) {
        const g = parsed[i] as Partial<BoundStagingGrant>;
        if (
          typeof g.workspaceRoot !== "string" ||
          typeof g.path !== "string" ||
          typeof g.operationId !== "string" ||
          typeof g.approvalToken !== "string"
        ) {
          continue;
        }
        let canonicalGrantWs: string;
        try {
          canonicalGrantWs = await realpath(g.workspaceRoot);
        } catch {
          continue;
        }
        if (
          canonicalGrantWs === canonicalReqWs &&
          g.path === req.path &&
          g.operationId === req.operationId &&
          safeTokenEqual(g.approvalToken, req.approvalToken)
        ) {
          matchedIndex = i;
          break;
        }
      }
      if (matchedIndex === -1) return false;

      const grantKey = `grant:${createHash("sha256")
        .update(`${canonicalReqWs}\0${req.path}\0${req.operationId}\0${req.approvalToken}`)
        .digest("hex")}`;

      const cp: SessionCheckpoint = (await store.load(consumedSessionId)) ?? {
        sessionId: consumedSessionId,
        status: "running",
        messages: [],
        completedEffects: {},
        updatedAt: new Date().toISOString(),
      };
      if (cp.completedEffects[grantKey]) {
        return false; // Already consumed (single-use)
      }

      await store.save({
        ...cp,
        completedEffects: {
          ...cp.completedEffects,
          [grantKey]: { output: JSON.stringify({ consumedAt: new Date().toISOString() }) },
        },
        updatedAt: new Date().toISOString(),
      });
      return true;
    } finally {
      release();
    }
  };
}

export async function runMcpServerCli(argv: readonly string[]): Promise<void> {
  const cfg = parseCliArgs(argv);
  const canonicalWorkspace = await realpath(cfg.workspace);
  const wsHash = createHash("sha256").update(canonicalWorkspace).digest("hex").slice(0, 16);
  const stateDir =
    cfg.stateDir ?? path.join(os.tmpdir(), "ai-agent-engineering-mcp-state", wsHash);
  await mkdir(stateDir, { recursive: true });

  const verifyServerApproval =
    cfg.enableStaging && cfg.approvalGrantsPath
      ? createFileBackedApprovalVerifier(cfg.approvalGrantsPath, stateDir)
      : undefined;

  const running = await startMcpHttpServer({
    serverName: "local-workspace-hygiene",
    serverVersion: "1.0.0",
    port: cfg.port,
    tools: createWorkspaceHygieneTools({
      workspaceRoot: canonicalWorkspace,
      stateDir,
      enableStaging: cfg.enableStaging,
      verifyServerApproval,
    }),
  });

  console.log(`MCP 2026-07-28 Stateless HTTP Server listening at ${running.url}`);
  console.log(`Mode: ${cfg.enableStaging ? "STAGING ENABLED (server-side bound grants required)" : "READ-ONLY (audit_workspace only)"}`);
  console.log(`Workspace root (loopback-only): ${canonicalWorkspace}`);
  console.log(`Workspace-scoped state dir: ${stateDir}`);
  console.log("\nTest discovery with curl:");
  console.log(
    `curl -s -X POST ${running.url} \\\n` +
      `  -H 'Accept: application/json, text/event-stream' \\\n` +
      `  -H 'Content-Type: application/json' \\\n` +
      `  -H 'Mcp-Method: server/discover' \\\n` +
      `  -H 'MCP-Protocol-Version: 2026-07-28' \\\n` +
      `  -d '{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}'`
  );

  const shutdown = async () => {
    await running.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runMcpServerCli(process.argv.slice(2)).catch((err) => {
    console.error(`[mcp-server-cli] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
