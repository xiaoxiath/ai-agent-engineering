/**
 * Standalone Local HTTP MCP Server CLI (MCP 2026-07-28, loopback-only).
 *
 * Usage:
 *   npm run mcp:server -- --workspace /path/to/dir --port 3877
 */

import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startMcpHttpServer } from "../protocols/mcp-http-server.js";
import { createWorkspaceHygieneTools } from "./local-hygiene-mcp-demo.js";

function parseArgs(argv: readonly string[]): { workspace: string; port: number; stateDir: string } {
  let workspace = process.cwd();
  let port = 3877;
  let stateDir = path.join(os.tmpdir(), "ai-agent-engineering-mcp-state");

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--workspace" && argv[i + 1]) {
      workspace = path.resolve(argv[++i]!);
    } else if (arg === "--port" && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid --port value: ${argv[i]}`);
      }
      port = parsed;
    } else if (arg === "--state-dir" && argv[i + 1]) {
      stateDir = path.resolve(argv[++i]!);
    }
  }
  return { workspace, port, stateDir };
}

const cfg = parseArgs(process.argv.slice(2));
await mkdir(cfg.stateDir, { recursive: true });

const running = await startMcpHttpServer({
  serverName: "local-workspace-hygiene",
  serverVersion: "1.0.0",
  port: cfg.port,
  tools: createWorkspaceHygieneTools({
    workspaceRoot: cfg.workspace,
    stateDir: cfg.stateDir,
  }),
});

console.log(`MCP 2026-07-28 Stateless HTTP Server listening at ${running.url}`);
console.log(`Workspace root (loopback-only): ${cfg.workspace}`);
console.log(`Idempotency state dir: ${cfg.stateDir}`);
console.log("\nTest discovery with curl:");
console.log(
  `curl -s -X POST ${running.url} \\\n` +
    `  -H 'Content-Type: application/json' \\\n` +
    `  -H 'Mcp-Method: server/discover' \\\n` +
    `  -H 'MCP-Protocol-Version: 2026-07-28' \\\n` +
    `  -d '{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28"}}}'`
);

const shutdown = async () => {
  await running.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
