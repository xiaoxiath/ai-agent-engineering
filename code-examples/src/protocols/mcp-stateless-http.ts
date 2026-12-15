/**
 * Stateless Streamable HTTP MCP Dispatcher (aligned with MCP Specification 2026-07-28, Ch13).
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
            resultType: "complete",
            ttlMs: 0,
            cacheScope: "private",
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
        body: {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            resultType: "complete",
            ttlMs: 0,
            cacheScope: "private",
            tools: list,
          },
        },
      };
    }

    if (req.method === "tools/call") {
      const name = typeof req.params?.name === "string" ? req.params.name : "";
      const headerToolName = getHeaderCaseInsensitive(requestHeaders, "mcp-name");
      if (!name || !headerToolName || !matchesMcpParamHeader(headerToolName, name)) {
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

      // Validate `Mcp-Param-*` headers for any statically reachable `x-mcp-header` property (MCP 2026-07-28 SEP-2243)
      const expectedParamHeaders = new Map<
        string,
        { pathLabel: string; headerName: string; expected: string }
      >();
      for (const { path: propPath, headerName } of extractXMcpHeaders(tool.definition.parameters)) {
        const val = valueAtOwnPath(args, propPath);
        if (val === undefined || val === null) continue;
        const stringVal = mcpParamPrimitiveToString(val);
        if (stringVal !== undefined) {
          expectedParamHeaders.set(`mcp-param-${headerName.toLowerCase()}`, {
            pathLabel: propPath.join("."),
            headerName,
            expected: stringVal,
          });
        }
      }
      for (const [lowerKey, { pathLabel, headerName, expected }] of expectedParamHeaders) {
        const actual = getHeaderCaseInsensitive(requestHeaders, lowerKey);
        if (actual === undefined || !matchesMcpParamHeader(actual, expected)) {
          return {
            status: 400,
            headers: responseHeaders,
            body: {
              jsonrpc: "2.0",
              id: req.id,
              error: {
                code: -32020,
                message:
                  actual === undefined
                    ? `Missing required header Mcp-Param-${headerName} for parameter "${pathLabel}"`
                    : `Header Mcp-Param-${headerName} ("${actual}") does not match argument "${pathLabel}"`,
              },
            },
          };
        }
      }
      if (requestHeaders) {
        for (const key of Object.keys(requestHeaders)) {
          const lower = key.toLowerCase();
          if (lower.startsWith("mcp-param-") && !expectedParamHeaders.has(lower)) {
            return {
              status: 400,
              headers: responseHeaders,
              body: {
                jsonrpc: "2.0",
                id: req.id,
                error: {
                  code: -32020,
                  message: `Unexpected header ${key} does not match any mirrored parameter in arguments`,
                },
              },
            };
          }
        }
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
              resultType: "complete",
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
              resultType: "complete",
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

    // Validate MCP 2026-07-28 `Mcp-Name` header mirroring for `resources/read` (`params.uri`)
    // and `prompts/get` (`params.name`) before returning 404/-32601 for the unimplemented subset.
    if (req.method === "resources/read" || req.method === "prompts/get") {
      const expectedTarget =
        req.method === "resources/read"
          ? typeof req.params?.uri === "string"
            ? req.params.uri
            : ""
          : typeof req.params?.name === "string"
            ? req.params.name
            : "";
      const headerName = getHeaderCaseInsensitive(requestHeaders, "mcp-name");
      if (!expectedTarget || !headerName || !matchesMcpParamHeader(headerName, expectedTarget)) {
        return {
          status: 400,
          headers: responseHeaders,
          body: {
            jsonrpc: "2.0",
            id: req.id,
            error: {
              code: -32020,
              message: !headerName
                ? `Missing required header Mcp-Name for ${req.method}`
                : `Header Mcp-Name ("${headerName}") does not match ${req.method} target ("${expectedTarget}")`,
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
        error: {
          code: -32601,
          message: `Unsupported MCP method "${req.method}" (reference server implements server/discover, tools/list, tools/call)`,
        },
      },
    };
  }
}

const BASE64_SENTINEL_PREFIX = "=?base64?";
const BASE64_SENTINEL_SUFFIX = "?=";

/**
 * Extracts statically reachable `x-mcp-header` parameter bindings via nested `properties` chains
 * per MCP 2026-07-28 (SEP-2243), so clients and servers mirror/validate `Mcp-Param-{name}` headers
 * at any nesting depth (and never under non-reachable keywords like `items`/`oneOf`/`anyOf`/`allOf`).
 */
export function extractXMcpHeaders(
  schema: unknown
): Array<{ readonly path: readonly string[]; readonly headerName: string }> {
  if (!schema || typeof schema !== "object") return [];
  const out: Array<{ readonly path: readonly string[]; readonly headerName: string }> = [];
  const seenLower = new Set<string>();

  const visit = (node: unknown, propPath: readonly string[]) => {
    if (!node || typeof node !== "object") return;
    const rec = node as Record<string, unknown>;
    if (propPath.length > 0 && "x-mcp-header" in rec) {
      const hdr = rec["x-mcp-header"];
      if (typeof hdr === "string" && /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(hdr)) {
        const lower = hdr.toLowerCase();
        if (!seenLower.has(lower)) {
          seenLower.add(lower);
          out.push({ path: propPath, headerName: hdr });
        }
      }
    }
    if (rec.properties && typeof rec.properties === "object" && !Array.isArray(rec.properties)) {
      for (const [propName, propSchema] of Object.entries(
        rec.properties as Record<string, unknown>
      )) {
        visit(propSchema, [...propPath, propName]);
      }
    }
  };

  visit(schema, []);
  return out;
}

function valueAtOwnPath(root: unknown, propPath: readonly string[]): unknown {
  let node: unknown = root;
  for (const key of propPath) {
    if (node === null || typeof node !== "object" || Array.isArray(node)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(node, key)) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

function mcpParamPrimitiveToString(val: unknown): string | undefined {
  if (typeof val === "string") return val;
  if (typeof val === "boolean") return val ? "true" : "false";
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return undefined;
    if (Number.isInteger(val) && !Number.isSafeInteger(val)) return undefined;
    return String(val);
  }
  return undefined;
}

function needsBase64HeaderEncoding(s: string): boolean {
  if (s.length === 0) return true;
  if (s.startsWith(BASE64_SENTINEL_PREFIX) && s.endsWith(BASE64_SENTINEL_SUFFIX)) return true;
  if (s !== s.trim()) return true;
  for (let i = 0; i < s.length; i++) {
    const c = s.codePointAt(i)!;
    if (c === 9 || (c >= 32 && c <= 126)) continue;
    return true;
  }
  return false;
}

/** Encodes a mirrored parameter value per MCP 2026-07-28 SEP-2243 (`=?base64?...?=` when non-ASCII/special). */
export function encodeMcpParamValue(value: string): string {
  return needsBase64HeaderEncoding(value)
    ? `${BASE64_SENTINEL_PREFIX}${Buffer.from(value, "utf8").toString("base64")}${BASE64_SENTINEL_SUFFIX}`
    : value;
}

/** Validates an inbound `Mcp-Param-*` header value (plain ASCII or `=?base64?...?=` UTF-8 sentinel). */
export function matchesMcpParamHeader(actual: string, expected: string): boolean {
  if (actual.startsWith(BASE64_SENTINEL_PREFIX) && actual.endsWith(BASE64_SENTINEL_SUFFIX)) {
    const b64 = actual.slice(BASE64_SENTINEL_PREFIX.length, -BASE64_SENTINEL_SUFFIX.length);
    if (b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return false;
    const buf = Buffer.from(b64, "base64");
    if (buf.toString("base64") !== b64) return false;
    try {
      const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
      return decoded === expected;
    } catch {
      return false;
    }
  }
  return !needsBase64HeaderEncoding(expected) && actual === expected;
}

/** Builds `mcp-param-*` headers for a `tools/call` invocation (handling nested paths and Base64 UTF-8). */
export function buildMcpParamHeaders(
  schema: unknown,
  args: Record<string, unknown>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { path: propPath, headerName } of extractXMcpHeaders(schema)) {
    const val = valueAtOwnPath(args, propPath);
    if (val === undefined || val === null) continue;
    const str = mcpParamPrimitiveToString(val);
    if (str === undefined) continue;
    out[`mcp-param-${headerName.toLowerCase()}`] = encodeMcpParamValue(str);
  }
  return out;
}
