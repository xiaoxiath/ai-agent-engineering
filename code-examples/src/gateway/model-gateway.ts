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

const MAX_PRE_COMMIT_BYTES = 64 * 1024;

function findSseSeparator(text: string): { readonly index: number; readonly length: number } | null {
  const lf = text.indexOf("\n\n");
  const crlf = text.indexOf("\r\n\r\n");
  if (lf === -1 && crlf === -1) return null;
  if (lf !== -1 && (crlf === -1 || lf < crlf)) return { index: lf, length: 2 };
  return { index: crlf, length: 4 };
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
  healthy: boolean;
}

export interface GatewayAttemptRecord {
  readonly attemptId: string;
  readonly requestId: string;
  readonly affinityKey: string;
  readonly deploymentId: string;
  readonly committed: boolean;
  readonly statusCode: number;
  readonly usageSource: "upstream" | "estimated_truncated" | "none";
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
  private readonly now: () => number;

  constructor(
    deployments: readonly UpstreamDeployment[],
    options: { readonly pinTtlMs?: number; readonly now?: () => number } = {}
  ) {
    this.deployments = [...deployments];
    this.pinTtlMs = options.pinTtlMs ?? 5 * 60_000;
    this.now = options.now ?? (() => Date.now());
  }

  select(params: {
    readonly affinityKey: string;
    readonly protocolFamily: UpstreamDeployment["protocolFamily"];
    readonly requireZdr?: boolean;
    readonly excludeIds?: ReadonlySet<string>;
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

    this.pins.set(pinKey, { deploymentId: best.id, expiresAt: nowMs + this.pinTtlMs });
    return best;
  }

  /** Re-pins the session onto the replacement deployment after failover (hysteresis). */
  repin(params: {
    readonly affinityKey: string;
    readonly protocolFamily: UpstreamDeployment["protocolFamily"];
    readonly requireZdr?: boolean;
    readonly deploymentId: string;
  }): void {
    const pinKey = `${params.protocolFamily}:${params.requireZdr ? "zdr" : "std"}:${params.affinityKey}`;
    this.pins.set(pinKey, {
      deploymentId: params.deploymentId,
      expiresAt: this.now() + this.pinTtlMs,
    });
  }
}

interface ParsedUsageState {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  outputTokens: number;
  sawFinalDelta: boolean;
}

/**
 * Side-channel SSE observer: extracts Anthropic-style usage without mutating raw bytes.
 * Crucially OVERWRITES cumulative `message_delta.usage.output_tokens` rather than summing.
 */
function observeSseBlock(rawBlock: string, state: ParsedUsageState): {
  isSemanticDelta: boolean;
  isErrorEvent: boolean;
  errorCode?: string;
} {
  let eventName = "";
  const dataLines: string[] = [];
  for (const line of rawBlock.split(/\r?\n/)) {
    if (line.startsWith("event:")) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trim());
    }
  }
  const dataStr = dataLines.join("\n");
  if (!dataStr || dataStr === "[DONE]") {
    return { isSemanticDelta: false, isErrorEvent: false };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(dataStr) as Record<string, unknown>;
  } catch {
    return { isSemanticDelta: false, isErrorEvent: false };
  }

  const type = String(parsed.type ?? eventName);
  if (type === "error") {
    const errObj = parsed.error as Record<string, unknown> | undefined;
    return {
      isSemanticDelta: false,
      isErrorEvent: true,
      errorCode: String(errObj?.type ?? "upstream_stream_error"),
    };
  }

  if (type === "message_start") {
    const msg = parsed.message as Record<string, unknown> | undefined;
    const usage = msg?.usage as Record<string, unknown> | undefined;
    if (usage) {
      const baseIn = Number(usage.input_tokens ?? 0);
      const cacheRead = Number(usage.cache_read_input_tokens ?? 0);
      const creation = usage.cache_creation as Record<string, unknown> | undefined;
      const write5m = Number(
        creation?.ephemeral_5m_input_tokens ?? usage.cache_creation_input_tokens ?? 0
      );
      const write1h = Number(creation?.ephemeral_1h_input_tokens ?? 0);
      state.inputTokens = baseIn + cacheRead + write5m + write1h;
      state.cacheReadTokens = cacheRead;
      state.cacheWrite5mTokens = write5m;
      state.cacheWrite1hTokens = write1h;
      if (typeof usage.output_tokens === "number") {
        state.outputTokens = usage.output_tokens;
      }
    }
    return { isSemanticDelta: false, isErrorEvent: false };
  }

  if (type === "message_delta") {
    const usage = parsed.usage as Record<string, unknown> | undefined;
    if (usage && typeof usage.output_tokens === "number") {
      // Cumulative count: OVERWRITE previous outputTokens, NEVER add!
      state.outputTokens = usage.output_tokens;
      state.sawFinalDelta = true;
    }
    return { isSemanticDelta: false, isErrorEvent: false };
  }

  if (type === "content_block_delta" || type === "content_block_start") {
    return { isSemanticDelta: true, isErrorEvent: false };
  }

  return { isSemanticDelta: false, isErrorEvent: false };
}

export interface ModelGatewayOptions {
  readonly router: StickyAffinityRouter;
  readonly keepaliveIntervalMs?: number;
  readonly maxFailovers?: number;
}

export class NativeModelGateway {
  private readonly router: StickyAffinityRouter;
  private readonly keepaliveIntervalMs: number;
  private readonly maxFailovers: number;
  private readonly ledger: GatewayAttemptRecord[] = [];
  private server?: Server;

  constructor(options: ModelGatewayOptions) {
    this.router = options.router;
    this.keepaliveIntervalMs = options.keepaliveIntervalMs ?? 15_000;
    this.maxFailovers = options.maxFailovers ?? 2;
  }

  getLedger(): readonly GatewayAttemptRecord[] {
    return [...this.ledger];
  }

  async listen(port = 0, host = "127.0.0.1"): Promise<{ readonly url: string; readonly port: number }> {
    if (this.server) throw new Error("Gateway server already listening");
    this.server = createServer((req, res) => {
      void this.handleRequest(req, res);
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

    const bodyChunks: Buffer[] = [];
    for await (const chunk of req) {
      bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(bodyChunks);

    const requestId = randomUUID();
    const affinityKey =
      String(req.headers["x-session-id"] ?? req.headers["x-claude-code-session-id"] ?? "anonymous");
    const requireZdr = String(req.headers["x-require-zdr"] ?? "").toLowerCase() === "true";
    const passthroughBeta = req.headers["anthropic-beta"];

    const excluded = new Set<string>();
    let clientClosed = false;
    let activeUpstreamAbort: AbortController | undefined;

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
      });

      if (!deployment) {
        if (!res.headersSent) {
          res.writeHead(503, { "content-type": "application/json" });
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
        return;
      }

      const attemptId = randomUUID();
      const upstreamAbort = new AbortController();
      activeUpstreamAbort = upstreamAbort;

      const usageState: ParsedUsageState = {
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWrite5mTokens: 0,
        cacheWrite1hTokens: 0,
        outputTokens: 0,
        sawFinalDelta: false,
      };

      const upstreamHeaders: Record<string, string> = {
        "content-type": "application/json",
        "x-request-id": requestId,
        "x-attempt-id": attemptId,
      };
      if (typeof passthroughBeta === "string" && passthroughBeta.length > 0) {
        upstreamHeaders["anthropic-beta"] = passthroughBeta;
      }

      let upstreamRes: Response;
      try {
        upstreamRes = await fetch(`${deployment.baseUrl}/v1/messages`, {
          method: "POST",
          headers: upstreamHeaders,
          body: rawBody,
          signal: upstreamAbort.signal,
        });
      } catch (err) {
        excluded.add(deployment.id);
        this.ledger.push({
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
          errorCode: err instanceof Error ? err.message : "network_error",
        });
        continue; // PRE_COMMIT network failure -> safe to failover
      }

      // PRE_COMMIT retryable status (503 / 529): safe to failover before committing headers.
      if (upstreamRes.status === 503 || upstreamRes.status === 529) {
        await upstreamRes.body?.cancel().catch(() => {});
        excluded.add(deployment.id);
        this.ledger.push({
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
        continue;
      }

      // Non-retryable upstream HTTP error (e.g. 400 / 401): passthrough verbatim, do NOT failover.
      if (!upstreamRes.ok || !upstreamRes.body) {
        const errBody = await upstreamRes.text().catch(() => "");
        this.ledger.push({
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
        res.writeHead(upstreamRes.status, {
          "content-type": upstreamRes.headers.get("content-type") ?? "application/json",
          "x-gateway-deployment": deployment.id,
        });
        res.end(errBody);
        return;
      }

      let committed = false;
      let streamErrorCode: string | undefined;
      const preCommitBuffer: string[] = [];
      let preCommitBytes = 0;
      let pendingText = "";
      const decoder = new TextDecoder("utf-8");

      const commitHeaders = async (): Promise<void> => {
        if (committed || clientClosed) return;
        committed = true;
        // Re-pin sticky slot only once replacement deployment actually commits healthy output.
        if (attempt > 0) {
          this.router.repin({
            affinityKey,
            protocolFamily: "anthropic",
            requireZdr,
            deploymentId: deployment.id,
          });
        }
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
        if (committed && !clientClosed && !res.writableEnded) {
          res.write(": keepalive\n\n");
        }
      }, this.keepaliveIntervalMs);
      keepaliveTimer.unref();

      const reader = upstreamRes.body.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          pendingText += decoder.decode(value, { stream: true });

          let sep: { readonly index: number; readonly length: number } | null;
          while ((sep = findSseSeparator(pendingText)) !== null) {
            const rawBlock = pendingText.slice(0, sep.index);
            const wireBlock = pendingText.slice(0, sep.index + sep.length);
            pendingText = pendingText.slice(sep.index + sep.length);

            const obs = observeSseBlock(rawBlock, usageState);
            if (obs.isErrorEvent) {
              streamErrorCode = obs.errorCode ?? "upstream_stream_error";
              if (!committed) {
                // PRE_COMMIT stream error -> abort this attempt and failover cleanly!
                await reader.cancel().catch(() => {});
                throw Object.assign(new Error(streamErrorCode), { preCommitRetryable: true });
              }
              // COMMITTED mid-stream error -> forward native error verbatim; NEVER silently retry.
              if (!clientClosed && !res.writableEnded) {
                await writeWithBackpressure(res, wireBlock);
              }
              continue;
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
                await commitHeaders();
              }
            }
          }
        }

        // Flush any clean stream that ended without semantic deltas (e.g. empty message).
        if (!committed && !clientClosed) {
          await commitHeaders();
        }
        if (pendingText.length > 0 && committed && !clientClosed && !res.writableEnded) {
          await writeWithBackpressure(res, pendingText);
        }
        if (!clientClosed && !res.writableEnded) {
          res.end();
        }

        const complete = usageState.sawFinalDelta && !streamErrorCode && !clientClosed;
        this.ledger.push({
          attemptId,
          requestId,
          affinityKey,
          deploymentId: deployment.id,
          committed,
          statusCode: 200,
          usageSource: complete ? "upstream" : "estimated_truncated",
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
        const isPreCommitRetryable =
          !committed &&
          !clientClosed &&
          typeof err === "object" &&
          err !== null &&
          "preCommitRetryable" in err;
        const errMsg = err instanceof Error ? err.message : String(err);

        this.ledger.push({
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
          excluded.add(deployment.id);
          continue;
        }

        // COMMITTED abnormal EOF or error: emit structured SSE error frame and close cleanly.
        if (committed && !clientClosed && !res.writableEnded) {
          res.write(
            `event: error\ndata: ${JSON.stringify({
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
  }
}
