/**
 * Stateless Streamable HTTP MCP Dispatcher (aligned with MCP Specification 2026-07-28, Ch12).
 *
 * Demonstrates the core architectural shifts of MCP 2026-07-28:
 * - Zero sticky sessions (no `Mcp-Session-Id` or stateful initialize handshake required)
 * - Enforces REQUIRED inbound gateway routing headers (`Mcp-Method` on all requests,
 *   `Mcp-Name` on `tools/call`) AND REQUIRED `MCP-Protocol-Version` header matching
 *   `_meta["io.modelcontextprotocol/protocolVersion"]` (HTTP 400 + JSON-RPC `-32020` on missing/mismatch)
 * - Returns HTTP 400 + JSON-RPC `-32022` (`UnsupportedProtocolVersionError`) with
 *   `data: { supported, requested }` for unsupported protocol versions on all requests
 *   (including `server/discover` for standard version negotiation)
 * - Implements `server/discover` (`supportedVersions` + `_meta["io.modelcontextprotocol/serverInfo"]`),
 *   `tools/list`, and `tools/call` with strict input validation and JSON-RPC error trapping
 */

import type { RegisteredTool } from "../core/types.js";
import { validateToolArgs } from "../tools/registry.js";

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

function getHeaderCaseInsensitive(
  headers: Record<string, string> | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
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

  async handlePost(
    req: JsonRpcRequest,
    requestHeaders?: Record<string, string>
  ): Promise<StatelessMcpResponse> {
    const responseHeaders: Record<string, string> = {
      "content-type": "application/json",
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
    };

    const isValidId =
      typeof req.id === "string" || (typeof req.id === "number" && Number.isFinite(req.id));
    const isValidMethod = typeof req.method === "string" && req.method.length > 0;
    const isValidParams =
      req.params === undefined ||
      (req.params !== null && typeof req.params === "object" && !Array.isArray(req.params));

    if (req.jsonrpc !== "2.0" || !isValidId || !isValidMethod || !isValidParams) {
      return {
        status: 400,
        headers: responseHeaders,
        body: {
          jsonrpc: "2.0",
          id: isValidId ? req.id : null,
          error: {
            code: -32600,
            message:
              'Invalid Request: expected jsonrpc="2.0", string/number id, non-empty string method, and optional object params',
          },
        },
      };
    }

    // 1. Required inbound gateway routing header `Mcp-Method` on all requests (-32020 on missing/mismatch)
    const headerMethod = getHeaderCaseInsensitive(requestHeaders, "mcp-method");
    if (!headerMethod || headerMethod !== req.method) {
      return {
        status: 400,
        headers: responseHeaders,
        body: {
          jsonrpc: "2.0",
          id: req.id,
          error: {
            code: -32020,
            message: !headerMethod
              ? `Missing required header Mcp-Method (expected "${req.method}")`
              : `Header Mcp-Method ("${headerMethod}") does not match body method ("${req.method}")`,
          },
        },
      };
    }

    // 2. Required `MCP-Protocol-Version` header AND `_meta["io.modelcontextprotocol/protocolVersion"]`
    //    MUST both be present and identical on every modern 2026-07-28 POST request (-32020 otherwise).
    const headerVersion = getHeaderCaseInsensitive(requestHeaders, "mcp-protocol-version");
    const meta = req.params?._meta as Record<string, unknown> | undefined;
    const metaVersion =
      typeof meta?.["io.modelcontextprotocol/protocolVersion"] === "string"
        ? (meta["io.modelcontextprotocol/protocolVersion"] as string)
        : undefined;

    if (!headerVersion || !metaVersion || headerVersion !== metaVersion) {
      return {
        status: 400,
        headers: responseHeaders,
        body: {
          jsonrpc: "2.0",
          id: req.id,
          error: {
            code: -32020,
            message:
              !headerVersion || !metaVersion
                ? 'Both MCP-Protocol-Version header and params._meta["io.modelcontextprotocol/protocolVersion"] are required.'
                : `Header MCP-Protocol-Version ("${headerVersion}") does not match _meta version ("${metaVersion}")`,
          },
        },
      };
    }

    // 3. Reject unsupported protocol version uniformly (including server/discover) with -32022 + supported list
    if (headerVersion !== MCP_PROTOCOL_VERSION) {
      return {
        status: 400,
        headers: responseHeaders,
        body: {
          jsonrpc: "2.0",
          id: req.id,
          error: {
            code: -32022,
            message: "Unsupported protocol version",
            data: {
              supported: [MCP_PROTOCOL_VERSION],
              requested: headerVersion,
            },
          },
        },
      };
    }

    if (req.method === "server/discover") {
      return {
        status: 200,
        headers: responseHeaders,
        body: {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            supportedVersions: [MCP_PROTOCOL_VERSION],
            capabilities: {
              tools: { listChanged: false },
            },
            _meta: {
              "io.modelcontextprotocol/serverInfo": {
                name: this.serverName,
                version: this.serverVersion,
              },
            },
          },
        },
      };
    }

    if (req.method === "tools/list") {
      const list = [...this.tools.values()]
        .sort((a, b) => (a.definition.name < b.definition.name ? -1 : a.definition.name > b.definition.name ? 1 : 0))
        .map((t) => ({
          name: t.definition.name,
          description: t.definition.description,
          inputSchema: t.definition.parameters,
        }));
      return {
        status: 200,
        headers: responseHeaders,
        body: { jsonrpc: "2.0", id: req.id, result: { tools: list } },
      };
    }

    if (req.method === "tools/call") {
      const name = String(req.params?.name ?? "");
      const headerToolName = getHeaderCaseInsensitive(requestHeaders, "mcp-name");
      if (!headerToolName || headerToolName !== name) {
        return {
          status: 400,
          headers: responseHeaders,
          body: {
            jsonrpc: "2.0",
            id: req.id,
            error: {
              code: -32020,
              message: !headerToolName
                ? `Missing required header Mcp-Name (expected "${name}")`
                : `Header Mcp-Name ("${headerToolName}") does not match body tool name ("${name}")`,
            },
          },
        };
      }

      const tool = this.tools.get(name);
      if (!tool) {
        return {
          status: 200,
          headers: responseHeaders,
          body: {
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32602, message: `Unknown tool "${name}"` },
          },
        };
      }

      const rawArgs = req.params?.arguments ?? {};
      if (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
        return {
          status: 200,
          headers: responseHeaders,
          body: {
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32602, message: "Tool arguments must be a JSON object" },
          },
        };
      }

      const args = rawArgs as Record<string, unknown>;
      const validationErr = validateToolArgs(tool.definition, args);
      if (validationErr) {
        return {
          status: 200,
          headers: responseHeaders,
          body: {
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32602, message: validationErr },
          },
        };
      }

      try {
        const result = await tool.execute(args, {
          sessionId: `stateless-${req.id}`,
          step: 1,
        });
        return {
          status: 200,
          headers: responseHeaders,
          body: {
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [{ type: "text", text: result.output }],
              isError: Boolean(result.isError),
            },
          },
        };
      } catch (err) {
        return {
          status: 200,
          headers: responseHeaders,
          body: {
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [
                {
                  type: "text",
                  text: `[TOOL_EXECUTION_ERROR] ${err instanceof Error ? err.message : String(err)}`,
                },
              ],
              isError: true,
            },
          },
        };
      }
    }

    return {
      status: 404,
      headers: responseHeaders,
      body: {
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32601, message: `Unsupported MCP method "${req.method}"` },
      },
    };
  }
}
