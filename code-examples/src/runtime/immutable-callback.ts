import { createHash } from "node:crypto";

/**
 * Minimal write-once object store abstraction (models S3 `If-None-Match: *` / GCS preconditions).
 */
export interface WriteOnceStore {
  get(key: string): Promise<Uint8Array | undefined>;
  putIfAbsent(key: string, body: Uint8Array): Promise<"created" | "exists">;
}

export interface FrozenCallback {
  readonly key: string;
  readonly body: Uint8Array;
  readonly sha256: string;
  readonly status: "created" | "existing";
  /** True if the optional delivered-command list had to be omitted due to `maxBytes`. */
  readonly deliveredListOmitted?: boolean;
}

export interface FreezeCallbackOptions {
  /** Optional byte ceiling for the published callback object. */
  readonly maxBytes?: number;
}

export class CallbackIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CallbackIntegrityError";
  }
}

const DELIVERED_FIELD = "delivered_command_ids";

/**
 * Reference in-memory write-once store with defensive buffer copies and atomic synchronous CAS.
 */
export class InMemoryWriteOnceStore implements WriteOnceStore {
  private readonly entries = new Map<string, Uint8Array>();

  async get(key: string): Promise<Uint8Array | undefined> {
    const found = this.entries.get(key);
    return found ? Uint8Array.from(found) : undefined;
  }

  async putIfAbsent(key: string, body: Uint8Array): Promise<"created" | "exists"> {
    if (this.entries.has(key)) {
      return "exists";
    }
    this.entries.set(key, Uint8Array.from(body));
    return "created";
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function parseJsonObject(bytes: Uint8Array, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    throw new CallbackIntegrityError(`${label} is not valid UTF-8 JSON.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CallbackIntegrityError(`${label} must be a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

function canonicalStringify(value: unknown): string {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "boolean" || t === "string") return JSON.stringify(value);
  if (t === "number") {
    if (!Number.isFinite(value)) {
      throw new CallbackIntegrityError("Callback JSON cannot contain non-finite numbers.");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(",")}]`;
  }
  if (t === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts: string[] = [];
    for (const k of keys) {
      const v = obj[k];
      if (v === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${canonicalStringify(v)}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new CallbackIntegrityError(`Unsupported JSON value type: ${t}`);
}

function cloneWithoutField(
  obj: Record<string, unknown>,
  excludedKey: string
): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(obj)) {
    if (key === excludedKey) continue;
    Object.defineProperty(out, key, {
      value: obj[key],
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

function normalizeCommandIds(ids: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const id of ids) {
    if (typeof id !== "string" || id.trim().length === 0) {
      throw new CallbackIntegrityError("Delivered command IDs must be non-empty strings.");
    }
    unique.add(id);
  }
  return Array.from(unique).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function validateDeliveredListField(value: unknown): void {
  if (!Array.isArray(value)) {
    throw new CallbackIntegrityError(`"${DELIVERED_FIELD}" in existing callback must be an array.`);
  }
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new CallbackIntegrityError(
        `Existing callback "${DELIVERED_FIELD}" contains invalid command ID.`
      );
    }
    if (seen.has(item)) {
      throw new CallbackIntegrityError(
        `Existing callback "${DELIVERED_FIELD}" contains duplicate command ID "${item}".`
      );
    }
    seen.add(item);
  }
}

/**
 * Publishes an immutable, write-once external callback payload so active push delivery and
 * passive status polling across rolling-config replicas ALWAYS observe identical bytes and SHA-256
 * (Ch08 §8.5).
 *
 * Key invariants:
 * - The internal strict `result` bytes remain untouched (no schema pollution for older readers).
 * - Optional `deliveredCommandIds` are deduplicated and stably sorted before freezing.
 * - On `putIfAbsent === "exists"`, the winning object is read back from storage and verified
 *   against `result` (never returning the losing replica's candidate bytes or accepting a
 *   mismatched/corrupted object).
 */
export async function freezeCallback(
  store: WriteOnceStore,
  key: string,
  result: Uint8Array,
  deliveredCommandIds?: readonly string[],
  options?: FreezeCallbackOptions
): Promise<FrozenCallback> {
  if (typeof key !== "string" || key.trim().length === 0) {
    throw new Error("Callback key must be a non-empty string.");
  }
  if (!(result instanceof Uint8Array) || result.byteLength === 0) {
    throw new CallbackIntegrityError("Base result bytes must be a non-empty Uint8Array.");
  }
  if (options?.maxBytes !== undefined) {
    if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0) {
      throw new RangeError("options.maxBytes must be a positive safe integer.");
    }
    if (result.byteLength > options.maxBytes) {
      throw new CallbackIntegrityError(
        `Base result (${result.byteLength} bytes) exceeds maxBytes (${options.maxBytes}).`
      );
    }
  }

  const baseObj = parseJsonObject(result, "Base result");
  if (Object.prototype.hasOwnProperty.call(baseObj, DELIVERED_FIELD)) {
    throw new CallbackIntegrityError(
      `Base result must not already include "${DELIVERED_FIELD}".`
    );
  }
  const canonicalBase = canonicalStringify(baseObj);

  let candidateBytes: Uint8Array;
  let deliveredListOmitted = false;

  if (deliveredCommandIds === undefined) {
    candidateBytes = Uint8Array.from(result);
  } else {
    const normalizedIds = normalizeCommandIds(deliveredCommandIds);
    const merged: Record<string, unknown> = cloneWithoutField(baseObj, DELIVERED_FIELD);
    Object.defineProperty(merged, DELIVERED_FIELD, {
      value: normalizedIds,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const encoded = Buffer.from(JSON.stringify(merged), "utf8");
    if (options?.maxBytes !== undefined && encoded.byteLength > options.maxBytes) {
      // Fail-safe fallback: publish exact base result rather than exceeding receiver payload cap.
      candidateBytes = Uint8Array.from(result);
      deliveredListOmitted = true;
    } else {
      candidateBytes = new Uint8Array(encoded);
    }
  }

  const outcome = await store.putIfAbsent(key, candidateBytes);
  if (outcome === "created") {
    const body = Uint8Array.from(candidateBytes);
    return {
      key,
      body,
      sha256: sha256Hex(body),
      status: "created",
      ...(deliveredListOmitted ? { deliveredListOmitted: true } : {}),
    };
  }

  // Lost the write-once race (or recovering after crash): MUST read and verify the winning object.
  const existing = await store.get(key);
  if (!existing) {
    throw new CallbackIntegrityError(
      `WriteOnceStore reported "${key}" exists, but get() returned undefined.`
    );
  }
  if (options?.maxBytes !== undefined && existing.byteLength > options.maxBytes) {
    throw new CallbackIntegrityError(
      `Existing callback (${existing.byteLength} bytes) exceeds maxBytes (${options.maxBytes}).`
    );
  }

  const exactMatch =
    existing.byteLength === result.byteLength && Buffer.compare(existing, result) === 0;
  if (!exactMatch) {
    const existingObj = parseJsonObject(existing, "Existing callback");
    if (Object.prototype.hasOwnProperty.call(existingObj, DELIVERED_FIELD)) {
      validateDeliveredListField(existingObj[DELIVERED_FIELD]);
    }
    const existingBase = cloneWithoutField(existingObj, DELIVERED_FIELD);
    if (canonicalStringify(existingBase) !== canonicalBase) {
      throw new CallbackIntegrityError(
        `Existing callback at "${key}" does not match base result payload.`
      );
    }
  }

  const winningBody = Uint8Array.from(existing);
  return {
    key,
    body: winningBody,
    sha256: sha256Hex(winningBody),
    status: "existing",
  };
}
