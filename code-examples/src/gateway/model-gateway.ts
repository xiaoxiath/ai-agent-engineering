/**
 * Zero-Dependency Native-Passthrough SSE Model Gateway Prototype (Ch12).
 *
 * Demonstrates the four production invariants that distinguish an Agent-oriented
 * Model Gateway from a naive stateless Chat proxy:
 * 1. Cache-Affinity Sticky Routing (HRW/Rendezvous hashing + TTL pin + re-pin on failover)
 *    with strict compliance hard-filtering (`requireZdr` never crosses boundaries).
 * 2. Native SSE Passthrough ("observe without mutating"): forwards provider-native
 *    events (including `signature_delta` / `thoughtSignature`) byte-for-byte.
 * 3. SSE Commit-Point State Machine (`PRE_COMMIT` vs `COMMITTED`):
 *    - `PRE_COMMIT` upstream 503/529 safely fails over to another compliant deployment.
 *    - `COMMITTED` (after first content/signature delta) NEVER silently retries;
 *      mid-stream errors emit structured `event: error` and mark truncated usage.
 * 4. Client-Disconnect Upstream Abort Propagation & Cumulative Usage Overwrite
 *    (Anthropic `message_delta` usage overwrites previous totals, never sums them).
 */

import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  ClientAbortedError,
  PayloadTooLargeError,
  readBoundedRequestBody,
  writePayloadTooLargeJson,
} from "./bounded-request-body.js";

const MAX_PRE_COMMIT_BYTES = 64 * 1024;
const DEFAULT_MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_PINS = 10_000;
const DEFAULT_MAX_LEDGER = 10_000;

const STANDARD_HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
]);

const RETRYABLE_STREAM_ERRORS = new Set([
  "overloaded_error",
  "api_error",
  "rate_limit_error",
  "service_unavailable",
]);

/**
 * Finds the first WHATWG-compliant SSE blank-line separator (`\r\n\r\n`, `\n\n`, `\r\r`,
 * or mixed line-ending pairs) WITHOUT regex backtracking so a single `\r\n` is always
 * treated atomically as ONE line ending. When `isEof` is false and a trailing `\r` sits
 * at the very end of the buffer, defers splitting so a cross-chunk `\r\n` is preserved.
 */
function findSseSeparator(
  text: string,
  isEof = false
): { readonly index: number; readonly length: number } | null {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== "\r" && ch !== "\n") continue;

    let len1: number;
    if (ch === "\r") {
      if (i + 1 === text.length) {
        if (!isEof) return null;
        len1 = 1;
      } else if (text[i + 1] === "\n") {
        len1 = 2;
      } else {
        len1 = 1;
      }
    } else {
      len1 = 1;
    }

    const next = i + len1;
    if (next >= text.length) break;

    const ch2 = text[next];
    if (ch2 === "\r") {
      if (next + 1 === text.length) {
        if (!isEof) return null;
        return { index: i, length: len1 + 1 };
      }
      if (text[next + 1] === "\n") {
        return { index: i, length: len1 + 2 };
      }
      return { index: i, length: len1 + 1 };
    }
    if (ch2 === "\n") {
      return { index: i, length: len1 + 1 };
    }

    // Advance past a CRLF line ending so `\n` is not re-inspected as a separate newline.
    i = next - 1;
  }
  return null;
}

function parseHopByHopHeaders(connectionHeader: string | string[] | undefined): Set<string> {
  const blocked = new Set(STANDARD_HOP_BY_HOP);
  if (!connectionHeader) return blocked;
  const raw = Array.isArray(connectionHeader) ? connectionHeader.join(",") : connectionHeader;
  for (const token of raw.split(",")) {
    const normalized = token.trim().toLowerCase();
    if (normalized) blocked.add(normalized);
  }
  return blocked;
}

function readSingleHeader(
  headers: IncomingMessage["headers"],
  name: string,
  hopByHop: ReadonlySet<string>
): string | undefined {
  if (hopByHop.has(name.toLowerCase())) return undefined;
  const val = headers[name.toLowerCase()];
  if (typeof val === "string" && val.length > 0) return val;
  if (Array.isArray(val) && val.length > 0) return val.join(", ");
  return undefined;
}

async function writeWithBackpressure(res: ServerResponse, chunk: string): Promise<void> {
  if (res.writableEnded || res.destroyed) return;
  if (!res.write(chunk)) {
    await new Promise<void>((resolve) => {
      const done = () => {
        res.off("drain", done);
        res.off("close", done);
        res.off("error", done);
        resolve();
      };
      res.once("drain", done);
      res.once("close", done);
      res.once("error", done);
    });
  }
}

export interface UpstreamDeployment {
  readonly id: string;
  readonly baseUrl: string;
  readonly protocolFamily: "anthropic" | "openai_responses" | "gemini";
  readonly zdrCompliant: boolean;
  readonly apiKey?: string;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  healthy: boolean;
}

export interface GatewayAttemptRecord {
  readonly attemptId: string;
  readonly requestId: string;
  readonly affinityKey: string;
  readonly deploymentId: string;
  readonly committed: boolean;
  readonly statusCode: number;
  readonly usageSource: "upstream" | "estimated_truncated" | "missing" | "none";
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWrite5mTokens: number;
  readonly cacheWrite1hTokens: number;
  readonly outputTokens: number;
  readonly clientAborted: boolean;
  readonly errorCode?: string;
}

interface PinEntry {
  deploymentId: string;
  expiresAt: number;
}

/**
 * Rendezvous (HRW) Cache-Affinity Router with TTL pin table and strict compliance filter.
 */
export class StickyAffinityRouter {
  private readonly deployments: UpstreamDeployment[];
  private readonly pins = new Map<string, PinEntry>();
  private readonly pinTtlMs: number;
  private readonly maxPins: number;
  private readonly now: () => number;

  constructor(
    deployments: readonly UpstreamDeployment[],
    options: { readonly pinTtlMs?: number; readonly maxPins?: number; readonly now?: () => number } = {}
  ) {
    this.deployments = [...deployments];
    this.pinTtlMs = options.pinTtlMs ?? 5 * 60_000;
    this.maxPins = options.maxPins ?? DEFAULT_MAX_PINS;
    this.now = options.now ?? (() => Date.now());
  }

  private prunePins(nowMs: number): void {
    if (this.pins.size < this.maxPins) return;
    for (const [key, entry] of this.pins) {
      if (entry.expiresAt <= nowMs) this.pins.delete(key);
    }
    while (this.pins.size >= this.maxPins) {
      const oldest = this.pins.keys().next().value;
      if (oldest === undefined) break;
      this.pins.delete(oldest);
    }
  }

  select(params: {
    readonly affinityKey: string;
    readonly protocolFamily: UpstreamDeployment["protocolFamily"];
    readonly requireZdr?: boolean;
    readonly excludeIds?: ReadonlySet<string>;
    readonly skipPin?: boolean;
  }): UpstreamDeployment | undefined {
    const eligible = this.deployments.filter(
      (d) =>
        d.healthy &&
        d.protocolFamily === params.protocolFamily &&
        (!params.requireZdr || d.zdrCompliant) &&
        !params.excludeIds?.has(d.id)
    );
    if (eligible.length === 0) return undefined;

    const nowMs = this.now();
    const pinKey = `${params.protocolFamily}:${params.requireZdr ? "zdr" : "std"}:${params.affinityKey}`;
    const existing = this.pins.get(pinKey);
    if (existing && existing.expiresAt > nowMs) {
      const pinned = eligible.find((d) => d.id === existing.deploymentId);
      if (pinned) {
        // Refresh sliding TTL while session remains active.
        existing.expiresAt = nowMs + this.pinTtlMs;
        return pinned;
      }
    } else if (existing) {
      this.pins.delete(pinKey);
    }

    // Rendezvous (Highest Random Weight) hashing minimizes churn when pool size changes.
    let best = eligible[0]!;
    let bestScore = "";
    for (const candidate of eligible) {
      const score = createHash("sha256")
        .update(`${params.affinityKey}:${candidate.id}`)
        .digest("hex");
      if (score > bestScore) {
        bestScore = score;
        best = candidate;
      }
    }

    if (!params.skipPin) {
      this.prunePins(nowMs);
      this.pins.set(pinKey, { deploymentId: best.id, expiresAt: nowMs + this.pinTtlMs });
    }
    return best;
  }

  /** Re-pins the session onto the replacement deployment after failover commits (hysteresis). */
  repin(params: {
    readonly affinityKey: string;
    readonly protocolFamily: UpstreamDeployment["protocolFamily"];
    readonly requireZdr?: boolean;
    readonly deploymentId: string;
  }): void {
    const nowMs = this.now();
    this.prunePins(nowMs);
    const pinKey = `${params.protocolFamily}:${params.requireZdr ? "zdr" : "std"}:${params.affinityKey}`;
    this.pins.set(pinKey, {
      deploymentId: params.deploymentId,
      expiresAt: nowMs + this.pinTtlMs,
    });
  }
}

interface ParsedUsageState {
  baseInputTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  outputTokens: number;
  sawMessageStart: boolean;
  sawFinalDelta: boolean;
  sawMessageStop: boolean;
  sawUsageTelemetry: boolean;
  usageInvalid: boolean;
}

function isSafeNonNegInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function recomputeTotalInput(state: ParsedUsageState): void {
  state.inputTokens =
    state.baseInputTokens +
    state.cacheReadTokens +
    state.cacheWrite5mTokens +
    state.cacheWrite1hTokens;
}

function applyCumulativeUsage(usage: Record<string, unknown>, state: ParsedUsageState): void {
  if (usage.input_tokens !== undefined) {
    if (isSafeNonNegInt(usage.input_tokens)) {
      state.baseInputTokens = usage.input_tokens;
      state.sawUsageTelemetry = true;
    } else {
      state.usageInvalid = true;
    }
  }
  if (usage.cache_read_input_tokens !== undefined) {
    if (isSafeNonNegInt(usage.cache_read_input_tokens)) {
      state.cacheReadTokens = usage.cache_read_input_tokens;
      state.sawUsageTelemetry = true;
    } else {
      state.usageInvalid = true;
    }
  }
  const creation = usage.cache_creation as Record<string, unknown> | undefined;
  const raw5m = creation?.ephemeral_5m_input_tokens;
  const raw1h = creation?.ephemeral_1h_input_tokens;
  const rawTotalWrite = usage.cache_creation_input_tokens;
  if (raw5m !== undefined && !isSafeNonNegInt(raw5m)) state.usageInvalid = true;
  if (raw1h !== undefined && !isSafeNonNegInt(raw1h)) state.usageInvalid = true;
  if (rawTotalWrite !== undefined && !isSafeNonNegInt(rawTotalWrite)) state.usageInvalid = true;

  const has5m = isSafeNonNegInt(raw5m);
  const has1h = isSafeNonNegInt(raw1h);
  const hasTotalWrite = isSafeNonNegInt(rawTotalWrite);

  if (has5m || has1h) {
    state.sawUsageTelemetry = true;
    if (has5m) state.cacheWrite5mTokens = raw5m;
    if (has1h) state.cacheWrite1hTokens = raw1h;
    if (hasTotalWrite && has5m && has1h && raw5m + raw1h !== rawTotalWrite) {
      state.usageInvalid = true;
    } else if (hasTotalWrite && !has5m && has1h) {
      if (raw1h > rawTotalWrite) state.usageInvalid = true;
      else state.cacheWrite5mTokens = rawTotalWrite - raw1h;
    } else if (hasTotalWrite && has5m && !has1h) {
      if (raw5m > rawTotalWrite) state.usageInvalid = true;
      else state.cacheWrite1hTokens = rawTotalWrite - raw5m;
    }
  } else if (hasTotalWrite) {
    state.sawUsageTelemetry = true;
    const totalWrite = rawTotalWrite;
    // Preserve already-known 5m/1h tier split when cumulative delta only repeats the same total.
    if (state.cacheWrite5mTokens + state.cacheWrite1hTokens !== totalWrite) {
      state.cacheWrite5mTokens = totalWrite;
      state.cacheWrite1hTokens = 0;
    }
  }

  if (usage.output_tokens !== undefined) {
    if (isSafeNonNegInt(usage.output_tokens)) {
      state.outputTokens = usage.output_tokens;
      state.sawUsageTelemetry = true;
    } else {
      state.usageInvalid = true;
    }
  }
  recomputeTotalInput(state);
}

/**
 * Side-channel SSE observer: extracts Anthropic-style usage without mutating raw bytes.
 * Crucially OVERWRITES cumulative `message_delta.usage` fields rather than summing.
 */
function observeSseBlock(rawBlock: string, state: ParsedUsageState): {
  isSemanticDelta: boolean;
  isErrorEvent: boolean;
  isRetryableError: boolean;
  errorCode?: string;
} {
  let eventName = "";
  const dataLines: string[] = [];
  for (const line of rawBlock.split(/\r\n|\r|\n/)) {
    if (line.startsWith("event:")) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trim());
    }
  }
  const dataStr = dataLines.join("\n");
  if (!dataStr) {
    return { isSemanticDelta: false, isErrorEvent: false, isRetryableError: false };
  }
  // Anthropic /v1/messages SSE terminates strictly with `message_stop`, NOT OpenAI's `data: [DONE]`.
  if (dataStr === "[DONE]") {
    return { isSemanticDelta: false, isErrorEvent: false, isRetryableError: false };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(dataStr) as Record<string, unknown>;
  } catch {
    return { isSemanticDelta: false, isErrorEvent: false, isRetryableError: false };
  }

  const type = String(parsed.type ?? eventName);
  if (type === "error") {
    const errObj = parsed.error as Record<string, unknown> | undefined;
    const errorCode = String(errObj?.type ?? "upstream_stream_error");
    return {
      isSemanticDelta: false,
      isErrorEvent: true,
      isRetryableError: RETRYABLE_STREAM_ERRORS.has(errorCode),
      errorCode,
    };
  }

  if (type === "message_start") {
    state.sawMessageStart = true;
    const msg = parsed.message as Record<string, unknown> | undefined;
    const usage = msg?.usage as Record<string, unknown> | undefined;
    if (usage) applyCumulativeUsage(usage, state);
    return { isSemanticDelta: false, isErrorEvent: false, isRetryableError: false };
  }

  if (type === "message_delta") {
    const usage = parsed.usage as Record<string, unknown> | undefined;
    if (usage) {
      // Cumulative counts: OVERWRITE previous totals, NEVER add!
      applyCumulativeUsage(usage, state);
      state.sawFinalDelta = true;
    }
    return { isSemanticDelta: false, isErrorEvent: false, isRetryableError: false };
  }

  if (type === "message_stop") {
    state.sawMessageStop = true;
    return { isSemanticDelta: false, isErrorEvent: false, isRetryableError: false };
  }

  if (type === "content_block_delta" || type === "content_block_start") {
    return { isSemanticDelta: true, isErrorEvent: false, isRetryableError: false };
  }

  return { isSemanticDelta: false, isErrorEvent: false, isRetryableError: false };
}

export interface ModelGatewayOptions {
  readonly router: StickyAffinityRouter;
  readonly keepaliveIntervalMs?: number;
  readonly maxFailovers?: number;
  readonly maxLedgerEntries?: number;
  /** Maximum wire-byte size accepted for POST /v1/messages (default: 16 MiB). */
  readonly maxRequestBodyBytes?: number;
}

export class NativeModelGateway {
  private readonly router: StickyAffinityRouter;
  private readonly keepaliveIntervalMs: number;
  private readonly maxFailovers: number;
  private readonly maxLedgerEntries: number;
  private readonly maxRequestBodyBytes: number;
  private readonly ledger: GatewayAttemptRecord[] = [];
  private server?: Server;

  constructor(options: ModelGatewayOptions) {
    this.router = options.router;
    this.keepaliveIntervalMs = options.keepaliveIntervalMs ?? 15_000;
    this.maxFailovers = Math.max(0, options.maxFailovers ?? 2);
    this.maxLedgerEntries = Math.max(1, options.maxLedgerEntries ?? DEFAULT_MAX_LEDGER);
    const bodyLimit = options.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES;
    if (!Number.isSafeInteger(bodyLimit) || bodyLimit < 0) {
      throw new RangeError("maxRequestBodyBytes must be a non-negative safe integer.");
    }
    this.maxRequestBodyBytes = bodyLimit;
  }

  private recordAttempt(entry: GatewayAttemptRecord): void {
    this.ledger.push(entry);
    if (this.ledger.length > this.maxLedgerEntries) {
      this.ledger.splice(0, this.ledger.length - this.maxLedgerEntries);
    }
  }

  getLedger(): readonly GatewayAttemptRecord[] {
    return [...this.ledger];
  }

  async listen(port = 0, host = "127.0.0.1"): Promise<{ readonly url: string; readonly port: number }> {
    if (this.server) throw new Error("Gateway server already listening");
    this.server = createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        if (!res.writableEnded && !res.destroyed) {
          if (!res.headersSent) {
            res.writeHead(500, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                error: {
                  type: "gateway_internal_error",
                  message: err instanceof Error ? err.message : String(err),
                },
              })
            );
          } else {
            res.end();
          }
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(port, host, () => resolve());
    });
    const addr = this.server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to resolve gateway address");
    return { url: `http://${host}:${addr.port}`, port: addr.port };
  }

  async close(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = undefined;
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST" || req.url !== "/v1/messages") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { type: "not_found", message: "Use POST /v1/messages" } }));
      return;
    }

    let rawBody: Buffer<ArrayBuffer>;
    try {
      rawBody = await readBoundedRequestBody(req, this.maxRequestBodyBytes);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        // Local wire-byte cap breached BEFORE routing: zero upstream calls, clean 413 close.
        writePayloadTooLargeJson(req, res, {
          error: {
            type: "payload_too_large",
            message: err.message,
            limit_bytes: err.limitBytes,
          },
        });
        return;
      }
      if (err instanceof ClientAbortedError) {
        // Client disconnected mid-upload; exit quietly without crashing server.
        return;
      }
      return;
    }

    const requestId = randomUUID();
    const hopByHop = parseHopByHopHeaders(req.headers.connection);
    const affinityKey =
      String(req.headers["x-session-id"] ?? req.headers["x-claude-code-session-id"] ?? "anonymous");
    const requireZdr = String(req.headers["x-require-zdr"] ?? "").toLowerCase() === "true";
    const passthroughBeta = readSingleHeader(req.headers, "anthropic-beta", hopByHop);
    const passthroughVersion = readSingleHeader(req.headers, "anthropic-version", hopByHop);
    const passthroughApiKey = readSingleHeader(req.headers, "x-api-key", hopByHop);
    const passthroughAuth = readSingleHeader(req.headers, "authorization", hopByHop);

    const excluded = new Set<string>();
    let clientClosed = false;
    let activeUpstreamAbort: AbortController | undefined;
    let lastAttemptFailure:
      | { readonly status: number; readonly errorCode: string; readonly retryAfter?: string }
      | undefined;

    res.on("close", () => {
      if (!res.writableEnded) {
        clientClosed = true;
        activeUpstreamAbort?.abort(new Error("Downstream client disconnected"));
      }
    });

    for (let attempt = 0; attempt <= this.maxFailovers; attempt++) {
      if (clientClosed) return;

      const deployment = this.router.select({
        affinityKey,
        protocolFamily: "anthropic",
        requireZdr,
        excludeIds: excluded,
        // Defer pinning replacement deployments until they actually commit healthy output.
        skipPin: attempt > 0,
      });

      if (!deployment) {
        if (!res.headersSent) {
          const headers: Record<string, string> = { "content-type": "application/json" };
          if (attempt > 0 && lastAttemptFailure) {
            if (lastAttemptFailure.retryAfter) headers["retry-after"] = lastAttemptFailure.retryAfter;
            res.writeHead(lastAttemptFailure.status, headers);
            res.end(
              JSON.stringify({
                error: {
                  type: lastAttemptFailure.errorCode,
                  message: `All eligible upstream deployments failed (last status ${lastAttemptFailure.status})`,
                },
              })
            );
          } else {
            res.writeHead(503, headers);
            res.end(
              JSON.stringify({
                error: {
                  type: "no_eligible_deployment",
                  message: requireZdr
                    ? "No healthy ZDR-compliant upstream deployment available (refused to cross compliance boundary)"
                    : "No healthy upstream deployment available",
                },
              })
            );
          }
        }
        return;
      }

      const attemptId = randomUUID();
      const upstreamAbort = new AbortController();
      activeUpstreamAbort = upstreamAbort;

      const usageState: ParsedUsageState = {
        baseInputTokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWrite5mTokens: 0,
        cacheWrite1hTokens: 0,
        outputTokens: 0,
        sawMessageStart: false,
        sawFinalDelta: false,
        sawMessageStop: false,
        sawUsageTelemetry: false,
        usageInvalid: false,
      };

      const upstreamHeaders: Record<string, string> = {
        "content-type": "application/json",
        "x-request-id": requestId,
        "x-attempt-id": attemptId,
      };
      if (passthroughBeta) upstreamHeaders["anthropic-beta"] = passthroughBeta;
      if (passthroughVersion) upstreamHeaders["anthropic-version"] = passthroughVersion;
      if (deployment.apiKey) {
        upstreamHeaders["x-api-key"] = deployment.apiKey;
      } else if (passthroughApiKey) {
        upstreamHeaders["x-api-key"] = passthroughApiKey;
      } else if (passthroughAuth) {
        upstreamHeaders["authorization"] = passthroughAuth;
      }
      if (deployment.extraHeaders) {
        for (const [k, v] of Object.entries(deployment.extraHeaders)) {
          upstreamHeaders[k.toLowerCase()] = v;
        }
      }

      let upstreamRes: Response;
      try {
        upstreamRes = await fetch(`${deployment.baseUrl}/v1/messages`, {
          method: "POST",
          headers: upstreamHeaders,
          body: rawBody,
          // NEVER auto-follow redirects: prevents bypassing ZDR/compliance routing filters!
          redirect: "manual",
          signal: upstreamAbort.signal,
        });
      } catch (err) {
        excluded.add(deployment.id);
        const errCode = err instanceof Error ? err.message : "network_error";
        lastAttemptFailure = { status: 502, errorCode: errCode };
        this.recordAttempt({
          attemptId,
          requestId,
          affinityKey,
          deploymentId: deployment.id,
          committed: false,
          statusCode: 0,
          usageSource: "none",
          inputTokens: 0,
          cacheReadTokens: 0,
          cacheWrite5mTokens: 0,
          cacheWrite1hTokens: 0,
          outputTokens: 0,
          clientAborted: clientClosed,
          errorCode: errCode,
        });
        continue; // PRE_COMMIT network failure -> safe to failover
      }

      // Block 3xx redirects explicitly to enforce strict ZDR/compliance routing boundary.
      if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
        await upstreamRes.body?.cancel().catch(() => {});
        this.recordAttempt({
          attemptId,
          requestId,
          affinityKey,
          deploymentId: deployment.id,
          committed: false,
          statusCode: upstreamRes.status,
          usageSource: "none",
          inputTokens: 0,
          cacheReadTokens: 0,
          cacheWrite5mTokens: 0,
          cacheWrite1hTokens: 0,
          outputTokens: 0,
          clientAborted: clientClosed,
          errorCode: "upstream_redirect_blocked",
        });
        if (!clientClosed && !res.headersSent) {
          res.writeHead(502, {
            "content-type": "application/json",
            "x-gateway-deployment": deployment.id,
          });
          res.end(
            JSON.stringify({
              error: {
                type: "upstream_redirect_blocked",
                message: `Blocked HTTP ${upstreamRes.status} redirect to preserve routing/ZDR boundary`,
              },
            })
          );
        }
        return;
      }

      // PRE_COMMIT retryable status (503 / 529): safe to failover before committing headers.
      if (upstreamRes.status === 503 || upstreamRes.status === 529) {
        const retryAfter = upstreamRes.headers.get("retry-after") ?? undefined;
        const errCode = `http_${upstreamRes.status}`;
        lastAttemptFailure = { status: upstreamRes.status, errorCode: errCode, retryAfter };
        await upstreamRes.body?.cancel().catch(() => {});
        excluded.add(deployment.id);
        this.recordAttempt({
          attemptId,
          requestId,
          affinityKey,
          deploymentId: deployment.id,
          committed: false,
          statusCode: upstreamRes.status,
          usageSource: "none",
          inputTokens: 0,
          cacheReadTokens: 0,
          cacheWrite5mTokens: 0,
          cacheWrite1hTokens: 0,
          outputTokens: 0,
          clientAborted: clientClosed,
          errorCode: errCode,
        });
        continue;
      }

      // Non-retryable upstream HTTP error (e.g. 400 / 401 / 413 / 429): passthrough raw bytes verbatim + Retry-After.
      if (!upstreamRes.ok || !upstreamRes.body) {
        const errBody = await upstreamRes
          .arrayBuffer()
          .then((ab) => Buffer.from(ab))
          .catch(() => Buffer.alloc(0));
        const retryAfter = upstreamRes.headers.get("retry-after");
        this.recordAttempt({
          attemptId,
          requestId,
          affinityKey,
          deploymentId: deployment.id,
          committed: false,
          statusCode: upstreamRes.status,
          usageSource: "none",
          inputTokens: 0,
          cacheReadTokens: 0,
          cacheWrite5mTokens: 0,
          cacheWrite1hTokens: 0,
          outputTokens: 0,
          clientAborted: clientClosed,
          errorCode: `http_${upstreamRes.status}`,
        });
        if (!clientClosed && !res.headersSent) {
          const outHeaders: Record<string, string> = {
            "content-type": upstreamRes.headers.get("content-type") ?? "application/json",
            "x-gateway-deployment": deployment.id,
          };
          if (retryAfter) outHeaders["retry-after"] = retryAfter;
          res.writeHead(upstreamRes.status, outHeaders);
          res.end(errBody);
        }
        return;
      }

      let committed = false;
      let repinned = false;
      let streamErrorCode: string | undefined;
      const preCommitBuffer: string[] = [];
      let preCommitBytes = 0;
      let pendingText = "";
      let oversizedPassthrough = false;
      const decoder = new TextDecoder("utf-8");

      const commitHeaders = async (allowRepin = true): Promise<void> => {
        if (clientClosed) return;
        // Re-pin sticky slot once replacement deployment produces semantic output—even if
        // headers were already flushed early due to >64 KiB pre-commit comments/pings.
        if (attempt > 0 && allowRepin && !repinned) {
          repinned = true;
          this.router.repin({
            affinityKey,
            protocolFamily: "anthropic",
            requireZdr,
            deploymentId: deployment.id,
          });
        }
        if (committed) return;
        committed = true;
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
          "x-gateway-deployment": deployment.id,
        });
        for (const buffered of preCommitBuffer) {
          await writeWithBackpressure(res, buffered);
        }
        preCommitBuffer.length = 0;
        preCommitBytes = 0;
      };

      const keepaliveTimer = setInterval(() => {
        // Respect downstream backpressure AND never inject keepalives mid-frame during oversized passthrough.
        if (
          committed &&
          !oversizedPassthrough &&
          !clientClosed &&
          !res.writableEnded &&
          !res.writableNeedDrain &&
          res.writableLength === 0
        ) {
          res.write(": keepalive\n\n");
        }
      }, this.keepaliveIntervalMs);
      keepaliveTimer.unref();

      const processBlock = async (rawBlock: string, wireBlock: string): Promise<void> => {
        const obs = observeSseBlock(rawBlock, usageState);
        if (obs.isErrorEvent) {
          streamErrorCode = obs.errorCode ?? "upstream_stream_error";
          if (!committed && obs.isRetryableError) {
            // PRE_COMMIT retryable stream error -> abort this attempt and failover cleanly!
            await reader.cancel().catch(() => {});
            throw Object.assign(new Error(streamErrorCode), { preCommitRetryable: true });
          }
          // Non-retryable PRE_COMMIT error (e.g. invalid_request_error) or COMMITTED mid-stream
          // error -> commit/forward native error verbatim; NEVER silently failover.
          if (!committed) {
            await commitHeaders(false);
          }
          if (!clientClosed && !res.writableEnded) {
            await writeWithBackpressure(res, wireBlock);
          }
          return;
        }

        if (obs.isSemanticDelta) {
          await commitHeaders();
        }

        if (committed) {
          if (!clientClosed && !res.writableEnded) {
            await writeWithBackpressure(res, wireBlock);
          }
        } else {
          preCommitBuffer.push(wireBlock);
          preCommitBytes += Buffer.byteLength(wireBlock, "utf8");
          if (preCommitBytes > MAX_PRE_COMMIT_BYTES) {
            await commitHeaders(false);
          }
        }
      };

      const reader = upstreamRes.body.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) {
            pendingText += decoder.decode();
            break;
          }
          pendingText += decoder.decode(value, { stream: true });

          let sep: { readonly index: number; readonly length: number } | null;
          while ((sep = findSseSeparator(pendingText, false)) !== null) {
            const rawBlock = pendingText.slice(0, sep.index);
            const wireBlock = pendingText.slice(0, sep.index + sep.length);
            pendingText = pendingText.slice(sep.index + sep.length);
            if (oversizedPassthrough) {
              oversizedPassthrough = false;
              if (!clientClosed && !res.writableEnded) {
                await writeWithBackpressure(res, wireBlock);
              }
              continue;
            }
            await processBlock(rawBlock, wireBlock);
          }

          // Enforce 64 KiB cap even on a single unterminated SSE frame to bound memory.
          const pendingBytes = Buffer.byteLength(pendingText, "utf8");
          if (!committed && preCommitBytes + pendingBytes > MAX_PRE_COMMIT_BYTES) {
            await commitHeaders(false);
          }
          if (committed && pendingBytes > MAX_PRE_COMMIT_BYTES) {
            // Keep trailing 3 chars in case a multi-byte CRLF separator spans chunks.
            const keepTail = Math.min(3, pendingText.length);
            const flushPart = pendingText.slice(0, pendingText.length - keepTail);
            pendingText = pendingText.slice(pendingText.length - keepTail);
            oversizedPassthrough = true;
            if (flushPart.length > 0 && !clientClosed && !res.writableEnded) {
              await writeWithBackpressure(res, flushPart);
            }
          }
        }

        // Parse any remaining complete separator at EOF (including trailing CR-based separators).
        let eofSep: { readonly index: number; readonly length: number } | null;
        while ((eofSep = findSseSeparator(pendingText, true)) !== null) {
          const rawBlock = pendingText.slice(0, eofSep.index);
          const wireBlock = pendingText.slice(0, eofSep.index + eofSep.length);
          pendingText = pendingText.slice(eofSep.index + eofSep.length);
          if (oversizedPassthrough) {
            oversizedPassthrough = false;
            if (!clientClosed && !res.writableEnded) {
              await writeWithBackpressure(res, wireBlock);
            }
            continue;
          }
          await processBlock(rawBlock, wireBlock);
        }

        // Detect premature upstream EOF: in Anthropic Messages SSE, every valid completed
        // stream MUST conclude with `message_stop` (unless an explicit SSE `error` event was
        // already received). Empty, comment-only, ping-only, or truncated streams without
        // `message_stop` MUST be treated as premature EOF (failover PRE_COMMIT, or explicit
        // `stream_truncated` error event POST_COMMIT) rather than silently succeeding.
        const hasDanglingFrame = oversizedPassthrough || pendingText.trim().length > 0;
        const prematureEof = !streamErrorCode && (hasDanglingFrame || !usageState.sawMessageStop);
        if (prematureEof && !committed && !clientClosed) {
          throw Object.assign(new Error("premature_eof_before_message_stop"), {
            preCommitRetryable: true,
          });
        }

        // Flush any clean stream that ended without semantic deltas (do NOT re-pin without semantic output).
        if (!committed && !clientClosed) {
          await commitHeaders(false);
        }
        if (prematureEof) {
          streamErrorCode = "premature_eof_before_message_stop";
          if (!clientClosed && !res.writableEnded) {
            // If partial bytes of an oversized frame were already streamed, close that frame boundary
            // cleanly with `\n\n` before emitting a standalone `event: error` frame.
            const prefixBreak = oversizedPassthrough ? "\n\n" : "";
            await writeWithBackpressure(
              res,
              `${prefixBreak}event: error\ndata: ${JSON.stringify({
                type: "error",
                error: {
                  type: "stream_truncated",
                  message: "Upstream closed SSE stream before completing frame/message_stop",
                },
              })}\n\n`
            );
          }
        } else if (pendingText.length > 0 && committed && !clientClosed && !res.writableEnded) {
          await writeWithBackpressure(res, pendingText);
        }
        if (!clientClosed && !res.writableEnded) {
          res.end();
        }

        const complete = !streamErrorCode && !clientClosed && usageState.sawMessageStop;
        const usageSource: GatewayAttemptRecord["usageSource"] = !complete
          ? "estimated_truncated"
          : usageState.sawUsageTelemetry && !usageState.usageInvalid
            ? "upstream"
            : "missing";
        this.recordAttempt({
          attemptId,
          requestId,
          affinityKey,
          deploymentId: deployment.id,
          committed,
          statusCode: 200,
          usageSource,
          inputTokens: usageState.inputTokens,
          cacheReadTokens: usageState.cacheReadTokens,
          cacheWrite5mTokens: usageState.cacheWrite5mTokens,
          cacheWrite1hTokens: usageState.cacheWrite1hTokens,
          outputTokens: usageState.outputTokens,
          clientAborted: clientClosed,
          errorCode: streamErrorCode,
        });
        return;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        // Any PRE_COMMIT transport/read failure OR tagged retryable stream error may failover!
        const isPreCommitRetryable = !committed && !clientClosed;

        this.recordAttempt({
          attemptId,
          requestId,
          affinityKey,
          deploymentId: deployment.id,
          committed,
          statusCode: committed ? 200 : 503,
          usageSource: committed ? "estimated_truncated" : "none",
          inputTokens: usageState.inputTokens,
          cacheReadTokens: usageState.cacheReadTokens,
          cacheWrite5mTokens: usageState.cacheWrite5mTokens,
          cacheWrite1hTokens: usageState.cacheWrite1hTokens,
          outputTokens: usageState.outputTokens,
          clientAborted: clientClosed,
          errorCode: streamErrorCode ?? errMsg,
        });

        if (isPreCommitRetryable) {
          lastAttemptFailure = { status: 503, errorCode: streamErrorCode ?? errMsg };
          excluded.add(deployment.id);
          continue;
        }

        // COMMITTED abnormal EOF or error: emit structured SSE error frame on a clean boundary.
        if (committed && !clientClosed && !res.writableEnded) {
          const prefixBreak = oversizedPassthrough ? "\n\n" : "";
          res.write(
            `${prefixBreak}event: error\ndata: ${JSON.stringify({
              type: "error",
              error: { type: "stream_truncated", message: errMsg },
            })}\n\n`
          );
          res.end();
        } else if (!committed && !clientClosed && !res.headersSent) {
          res.writeHead(502, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { type: "bad_gateway", message: errMsg } }));
        }
        return;
      } finally {
        clearInterval(keepaliveTimer);
      }
    }

    // All failover attempts exhausted without committing a response: terminate downstream cleanly!
    if (!clientClosed && !res.writableEnded) {
      if (!res.headersSent) {
        const failure = lastAttemptFailure ?? {
          status: 503,
          errorCode: "upstream_failover_exhausted",
        };
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (failure.retryAfter) headers["retry-after"] = failure.retryAfter;
        res.writeHead(failure.status, headers);
        res.end(
          JSON.stringify({
            error: {
              type: failure.errorCode,
              message: `Upstream failover budget exhausted after ${this.maxFailovers + 1} attempt(s)`,
            },
          })
        );
      } else {
        res.end();
      }
    }
  }
}
