/**
 * Stateless Streamable HTTP MCP Server Handler (MCP Specification 2026-07-28, Ch12).
 *
 * Highlights the architectural shift of MCP 2026-07-28:
 * - Zero sticky sessions (no `Mcp-Session-Id` or stateful initialize handshake required)
 * - Every HTTP POST carries protocol version & client info per request inside `_meta`
 * - Supports `server/discover`, `tools/list`, and `tools/call` over JSON-RPC 2.0
 * - Emits routing headers (`Mcp-Method`, `Mcp-Name`) for stateless gateway observability
 */

import type { RegisteredTool } from "../core/types.js";

export const MCP_PROTOCOL_VERSION = "2026-07-28";

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id: string | number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface StatelessMcpResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

export class StatelessMcpHandler {
  private readonly serverName: string;
  private readonly serverVersion: string;
  private readonly tools = new Map<string, RegisteredTool>();

  constructor(serverName: string, serverVersion: string, tools: readonly RegisteredTool[]) {
    this.serverName = serverName;
    this.serverVersion = serverVersion;
    for (const t of tools) this.tools.set(t.definition.name, t);
  }

  async handlePost(req: JsonRpcRequest): Promise<StatelessMcpResponse> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      "mcp-method": req.method,
    };

    if (req.jsonrpc !== "2.0") {
      return {
        status: 400,
        headers,
        body: {
          jsonrpc: "2.0",
          id: req.id ?? null,
          error: { code: -32600, message: "Invalid JSON-RPC version; expected 2.0" },
        },
      };
    }

    if (req.method === "server/discover") {
      return {
        status: 200,
        headers,
        body: {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            serverInfo: { name: this.serverName, version: this.serverVersion },
            supportedProtocolVersions: [MCP_PROTOCOL_VERSION],
            capabilities: {
              tools: { listChanged: false },
              extensions: {
                "io.modelcontextprotocol/tasks": false,
                "io.modelcontextprotocol/ui": false,
              },
            },
          },
        },
      };
    }

    if (req.method === "tools/list") {
      const list = [...this.tools.values()]
        .sort((a, b) => a.definition.name.localeCompare(b.definition.name))
        .map((t) => ({
          name: t.definition.name,
          description: t.definition.description,
          inputSchema: t.definition.parameters,
        }));
      return {
        status: 200,
        headers,
        body: { jsonrpc: "2.0", id: req.id, result: { tools: list } },
      };
    }

    if (req.method === "tools/call") {
      const name = String(req.params?.name ?? "");
      headers["mcp-name"] = name;
      const tool = this.tools.get(name);
      if (!tool) {
        return {
          status: 404,
          headers,
          body: {
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32602, message: `Unknown tool "${name}"` },
          },
        };
      }
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
      const result = await tool.execute(args, {
        sessionId: `stateless-${req.id}`,
        step: 1,
      });
      return {
        status: 200,
        headers,
        body: {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [{ type: "text", text: result.output }],
            isError: Boolean(result.isError),
          },
        },
      };
    }

    return {
      status: 404,
      headers,
      body: {
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32601, message: `Unsupported MCP method "${req.method}"` },
      },
    };
  }
}
