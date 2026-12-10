/**
 * Real Local Streamable HTTP MCP Server & Client (Zero-Mock, Node.js standard library).
 *
 * Wraps `StatelessMcpHandler` (Ch12, MCP 2026-07-28) over a real `node:http` TCP server
 * bound strictly to loopback (`127.0.0.1`), adding transport-layer security controls:
 * - Loopback-only binding by default + `Host` & `Origin` validation (DNS-rebinding mitigation)
 * - Strict `POST /mcp` routing (`405` / `404`), `application/json` enforcement (`415`)
 * - Bounded request body streaming (`maxBodyBytes`, default 1 MiB -> `413 Payload Too Large`)
 * - JSON parse & JSON-RPC object validation (`400` + `-32700` / `-32600`)
 * - Native `fetch` HTTP client (`StatelessMcpHttpClient`) & fail-closed remote tool adapter
 */

import http from "node:http";
import type { AddressInfo } from "node:net";
import type { RegisteredTool, ToolDefinition } from "../core/types.js";
import {
  MCP_PROTOCOL_VERSION,
  StatelessMcpHandler,
  type JsonRpcRequest,
} from "./mcp-stateless-http.js";

export interface McpHttpServerOptions {
  readonly serverName: string;
  readonly serverVersion: string;
  readonly tools: readonly RegisteredTool[];
  readonly host?: "127.0.0.1" | "::1";
  readonly port?: number;
  readonly maxBodyBytes?: number;
}

export interface RunningMcpHttpServer {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  close(): Promise<void>;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function isAllowedLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  try {
    const parsed = new URL(`http://${hostHeader.trim()}`);
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isAllowedLoopbackOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return true; // Non-browser clients omit Origin.
  try {
    const parsed = new URL(originHeader.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function normalizeIncomingHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v === "string") {
      out[k.toLowerCase()] = v;
    } else if (Array.isArray(v)) {
      out[k.toLowerCase()] = v.join(", ");
    }
  }
  return out;
}

function readBoundedBody(req: http.IncomingMessage, maxBodyBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > maxBodyBytes) {
        const err = new Error(`Request body exceeded limit of ${maxBodyBytes} bytes.`);
        (err as Error & { statusCode?: number }).statusCode = 413;
        req.pause();
        fail(err);
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });

    req.on("error", (err) => fail(err));
  });
}

function writeJson(
  res: http.ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload, "utf8")),
    ...extraHeaders,
  });
  res.end(payload);
}

/**
 * Starts a real loopback HTTP server exposing `POST /mcp` backed by `StatelessMcpHandler`.
 */
export async function startMcpHttpServer(
  options: McpHttpServerOptions
): Promise<RunningMcpHttpServer> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
  const handler = new StatelessMcpHandler(
    options.serverName,
    options.serverVersion,
    options.tools
  );

  const server = http.createServer(async (req, res) => {
    try {
      // DNS-rebinding defense: validate Host and Origin before touching body or handlers.
      const hostHeader = typeof req.headers.host === "string" ? req.headers.host : undefined;
      if (!isAllowedLoopbackHostHeader(hostHeader)) {
        writeJson(res, 403, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32000, message: "Forbidden Host header (loopback only)." },
        });
        return;
      }

      const originHeader = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
      if (!isAllowedLoopbackOrigin(originHeader)) {
        writeJson(res, 403, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32000, message: "Forbidden Origin header (loopback only)." },
        });
        return;
      }

      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (pathname !== "/mcp") {
        writeJson(res, 404, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32601, message: `Not found: ${pathname}. Expected POST /mcp.` },
        });
        return;
      }

      if (req.method !== "POST") {
        writeJson(
          res,
          405,
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Method Not Allowed. Use POST /mcp." },
          },
          { allow: "POST" }
        );
        return;
      }

      const contentType = String(req.headers["content-type"] ?? "")
        .split(";")[0]
        ?.trim()
        .toLowerCase();
      if (contentType !== "application/json") {
        writeJson(res, 415, {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32600,
            message: 'Unsupported Media Type. Expected "application/json".',
          },
        });
        return;
      }

      let rawBody: string;
      try {
        rawBody = await readBoundedBody(req, maxBodyBytes);
      } catch (err) {
        const statusCode = (err as Error & { statusCode?: number }).statusCode;
        if (statusCode === 413) {
          writeJson(res, 413, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: (err as Error).message },
          });
          req.destroy();
          return;
        }
        throw err;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        writeJson(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error: invalid JSON body." },
        });
        return;
      }

      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        writeJson(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request: JSON-RPC body must be an object." },
        });
        return;
      }

      const normalizedHeaders = normalizeIncomingHeaders(req.headers);
      const mcpResp = await handler.handlePost(parsed as JsonRpcRequest, normalizedHeaders);
      writeJson(res, mcpResp.status, mcpResp.body, mcpResp.headers);
    } catch (err) {
      if (!res.headersSent) {
        writeJson(res, 500, {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32603,
            message: `Internal server error: ${err instanceof Error ? err.message : String(err)}`,
          },
        });
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const boundHost = addr.address.includes(":") ? `[${addr.address}]` : addr.address;
  const url = `http://${boundHost}:${addr.port}/mcp`;

  return {
    url,
    host: addr.address,
    port: addr.port,
    close(): Promise<void> {
      return new Promise((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

export interface McpRemoteToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: ToolDefinition["parameters"];
}

export interface McpDiscoverResult {
  readonly supportedVersions: readonly string[];
  readonly capabilities: Record<string, unknown>;
  readonly serverInfo?: { readonly name: string; readonly version: string };
}

/**
 * Zero-dependency HTTP client speaking MCP 2026-07-28 Stateless Streamable HTTP over `fetch`.
 */
export class StatelessMcpHttpClient {
  private readonly endpointUrl: string;
  private readonly protocolVersion: string;
  private nextId = 1;

  constructor(endpointUrl: string, protocolVersion = MCP_PROTOCOL_VERSION) {
    this.endpointUrl = endpointUrl;
    this.protocolVersion = protocolVersion;
  }

  async rawPost(
    body: Record<string, unknown>,
    headers: Record<string, string>
  ): Promise<{ status: number; headers: Headers; body: Record<string, unknown> }> {
    const res = await fetch(this.endpointUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    });
    const parsed = (await res.json()) as Record<string, unknown>;
    return { status: res.status, headers: res.headers, body: parsed };
  }

  async discover(): Promise<McpDiscoverResult> {
    const id = this.nextId++;
    const resp = await this.rawPost(
      {
        jsonrpc: "2.0",
        id,
        method: "server/discover",
        params: {
          _meta: { "io.modelcontextprotocol/protocolVersion": this.protocolVersion },
        },
      },
      {
        "mcp-method": "server/discover",
        "mcp-protocol-version": this.protocolVersion,
      }
    );
    if (resp.status !== 200 || resp.body.error) {
      throw new Error(`MCP server/discover failed (${resp.status}): ${JSON.stringify(resp.body)}`);
    }
    const result = resp.body.result as Record<string, unknown>;
    const meta = result._meta as Record<string, unknown> | undefined;
    return {
      supportedVersions: (result.supportedVersions as string[]) ?? [],
      capabilities: (result.capabilities as Record<string, unknown>) ?? {},
      serverInfo: meta?.["io.modelcontextprotocol/serverInfo"] as
        | { name: string; version: string }
        | undefined,
    };
  }

  async listTools(): Promise<McpRemoteToolDescriptor[]> {
    const id = this.nextId++;
    const resp = await this.rawPost(
      {
        jsonrpc: "2.0",
        id,
        method: "tools/list",
        params: {
          _meta: { "io.modelcontextprotocol/protocolVersion": this.protocolVersion },
        },
      },
      {
        "mcp-method": "tools/list",
        "mcp-protocol-version": this.protocolVersion,
      }
    );
    if (resp.status !== 200 || resp.body.error) {
      throw new Error(`MCP tools/list failed (${resp.status}): ${JSON.stringify(resp.body)}`);
    }
    const result = resp.body.result as { tools?: McpRemoteToolDescriptor[] };
    return result.tools ?? [];
  }

  async callTool(
    name: string,
    args: Record<string, unknown>
  ): Promise<{ output: string; isError: boolean }> {
    const id = this.nextId++;
    const resp = await this.rawPost(
      {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: { "io.modelcontextprotocol/protocolVersion": this.protocolVersion },
        },
      },
      {
        "mcp-method": "tools/call",
        "mcp-name": name,
        "mcp-protocol-version": this.protocolVersion,
      }
    );
    if (resp.status !== 200 || resp.body.error) {
      const errObj = resp.body.error as { code?: number; message?: string } | undefined;
      return {
        output: `[MCP_RPC_ERROR ${resp.status}/${errObj?.code ?? "unknown"}] ${errObj?.message ?? JSON.stringify(resp.body)}`,
        isError: true,
      };
    }
    const result = resp.body.result as {
      content?: Array<{ type: string; text?: string }>;
      isError?: boolean;
    };
    const text = (result.content ?? [])
      .map((c) => c.text ?? "")
      .join("\n");
    return { output: text, isError: Boolean(result.isError) };
  }
}

/**
 * Adapts a remote HTTP MCP tool descriptor into a local `RegisteredTool`.
 *
 * Security design (fail-closed): `sideEffect` MUST come from the host's trusted local policy
 * map—NOT blindly from remote server metadata. If omitted (`undefined`), `PolicyEngine`
 * automatically requires human approval (`ask_human`).
 */
export function createMcpRemoteTool(
  client: StatelessMcpHttpClient,
  descriptor: McpRemoteToolDescriptor,
  trustedSideEffect?: ToolDefinition["sideEffect"]
): RegisteredTool {
  return {
    definition: {
      name: descriptor.name,
      description: descriptor.description,
      parameters: descriptor.inputSchema,
      sideEffect: trustedSideEffect,
    },
    async execute(args) {
      const res = await client.callTool(descriptor.name, args);
      return { output: res.output, isError: res.isError };
    },
  };
}
