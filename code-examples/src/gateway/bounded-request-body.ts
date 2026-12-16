import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Error raised when an incoming HTTP request body exceeds the configured wire-byte limit.
 * Distinct from model token-window overflow (`context_overflow`): compacting text or blindly
 * retrying the identical payload will fail again with HTTP 413.
 */
export class PayloadTooLargeError extends Error {
  readonly statusCode = 413 as const;
  readonly limitBytes: number;
  readonly receivedBytes?: number;

  constructor(limitBytes: number, receivedBytes?: number) {
    super(
      receivedBytes !== undefined
        ? `Request body exceeded limit of ${limitBytes} bytes (saw ${receivedBytes} bytes).`
        : `Request body exceeded limit of ${limitBytes} bytes.`
    );
    this.name = "PayloadTooLargeError";
    this.limitBytes = limitBytes;
    this.receivedBytes = receivedBytes;
  }
}

/**
 * Error raised when the client aborts or closes the TCP connection before finishing the upload.
 */
export class ClientAbortedError extends Error {
  constructor(message = "Client disconnected before request body completed.") {
    super(message);
    this.name = "ClientAbortedError";
  }
}

const STRICT_UINT_RE = /^\d+$/;

function parseDeclaredContentLength(header: string | string[] | undefined): number | undefined {
  if (header === undefined) return undefined;
  const values = Array.isArray(header) ? header : [header];
  let maxDeclared: number | undefined;
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!STRICT_UINT_RE.test(trimmed)) continue;
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed)) return Number.MAX_SAFE_INTEGER;
    if (maxDeclared === undefined || parsed > maxDeclared) {
      maxDeclared = parsed;
    }
  }
  return maxDeclared;
}

/**
 * Reads an HTTP request body strictly bounded by wire bytes (`Buffer.length`, never JS `.length`).
 *
 * Guarantees (within the HTTP message body framed by Node's HTTP parser per RFC 9112 §6.3):
 * - Fast-rejects requests whose declared `Content-Length` already exceeds `maxBytes`.
 * - Still enforces exact streaming byte count chunk-by-chunk (handles chunked encoding,
 *   missing `Content-Length`, multi-byte UTF-8, and Base64 multimodal payloads).
 * - Returns the raw `Buffer` untouched so protocol gateways preserve byte-level transparency.
 */
export function readBoundedRequestBody(
  req: IncomingMessage,
  maxBytes: number
): Promise<Buffer<ArrayBuffer>> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    return Promise.reject(new RangeError("maxBytes must be a non-negative safe integer."));
  }

  const declared = parseDeclaredContentLength(req.headers["content-length"]);
  if (declared !== undefined && declared > maxBytes) {
    req.pause();
    return Promise.reject(new PayloadTooLargeError(maxBytes, declared));
  }

  return new Promise<Buffer<ArrayBuffer>>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("aborted", onAborted);
      req.off("close", onClose);
      req.off("error", onError);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        req.pause();
        fail(new PayloadTooLargeError(maxBytes, totalBytes));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      if (!req.complete) {
        fail(new ClientAbortedError());
        return;
      }
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, totalBytes));
    };

    const onAborted = () => {
      fail(new ClientAbortedError());
    };

    const onClose = () => {
      if (!settled && !req.complete) {
        fail(new ClientAbortedError());
      }
    };

    const onError = (err: Error) => {
      fail(err);
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("aborted", onAborted);
    req.on("close", onClose);
    req.on("error", onError);
  });
}

/**
 * Writes a `413 Payload Too Large` JSON response with `Connection: close` and gracefully ends
 * the socket ONLY after the response flushes, preventing client connection pools from seeing
 * `ECONNRESET` on subsequent requests.
 */
export function writePayloadTooLargeJson(
  req: IncomingMessage,
  res: ServerResponse,
  body: Record<string, unknown>
): void {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  if (!res.headersSent) {
    res.writeHead(413, {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(Buffer.byteLength(payload, "utf8")),
      connection: "close",
    });
  }
  res.end(payload, () => {
    req.socket?.end();
  });
}
