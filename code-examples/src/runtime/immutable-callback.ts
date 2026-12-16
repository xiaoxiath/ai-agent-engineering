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
const MAX_JSON_DEPTH = 128;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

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

type StrictJsonValue =
  | { readonly kind: "null" }
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "number"; readonly raw: string; readonly canonicalNum: string }
  | { readonly kind: "array"; readonly items: readonly StrictJsonValue[] }
  | { readonly kind: "object"; readonly entries: readonly (readonly [string, StrictJsonValue])[] };

function canonicalizeStrictNumber(raw: string, label: string): string {
  const jsNum = Number(raw);
  if (!Number.isFinite(jsNum)) {
    throw new CallbackIntegrityError(`${label} contains a non-finite JSON number "${raw}".`);
  }

  // Exact decimal decomposition using BigInt exponent so arbitrarily small/large
  // scientific-notation exponents never lose precision during adjustment.
  let idx = 0;
  let negative = false;
  if (raw[0] === "-") {
    negative = true;
    idx = 1;
  }
  const expPos = raw.search(/[eE]/);
  const mantissaPart = expPos === -1 ? raw.slice(idx) : raw.slice(idx, expPos);
  let exp: bigint;
  try {
    exp = expPos === -1 ? 0n : BigInt(raw.slice(expPos + 1));
  } catch {
    throw new CallbackIntegrityError(`${label} contains an invalid exponent in "${raw}".`);
  }

  const dotPos = mantissaPart.indexOf(".");
  let digits: string;
  if (dotPos === -1) {
    digits = mantissaPart;
  } else {
    digits = mantissaPart.slice(0, dotPos) + mantissaPart.slice(dotPos + 1);
    exp -= BigInt(mantissaPart.length - dotPos - 1);
  }

  digits = digits.replace(/^0+/, "");
  if (digits.length === 0) {
    return "0";
  }
  const trimmed = digits.replace(/0+$/, "");
  exp += BigInt(digits.length - trimmed.length);
  digits = trimmed;

  // Reject unsafe integers (outside IEEE-754 safe precision [-2^53+1, 2^53-1]) per RFC 8259 §6
  // so large IDs are never silently rounded by JSON consumers or serializers.
  if (exp >= 0n) {
    if (BigInt(digits.length) + exp > 16n) {
      throw new CallbackIntegrityError(
        `${label} contains unsafe integer "${raw}" exceeding IEEE-754 safe precision; encode large integers as strings.`
      );
    }
    const intVal = BigInt((negative ? "-" : "") + digits + "0".repeat(Number(exp)));
    if (intVal < MIN_SAFE_BIGINT || intVal > MAX_SAFE_BIGINT) {
      throw new CallbackIntegrityError(
        `${label} contains unsafe integer "${raw}" exceeding IEEE-754 safe precision; encode large integers as strings.`
      );
    }
  }

  return `${negative ? "-" : ""}${digits}e${exp.toString()}`;
}

/**
 * Strict RFC 8259 JSON parser (zero runtime dependencies):
 * - Rejects malformed UTF-8 (via fatal TextDecoder) and BOM.
 * - Rejects duplicate object keys at every nesting depth (including duplicate `delivered_command_ids`).
 * - Rejects unsafe integers (> 2^53 - 1) and preserves lossless raw number lexemes for exact comparison.
 */
function parseStrictJsonObject(
  bytes: Uint8Array,
  label: string
): Extract<StrictJsonValue, { readonly kind: "object" }> {
  let text: string;
  try {
    text = STRICT_UTF8_DECODER.decode(bytes);
  } catch {
    throw new CallbackIntegrityError(`${label} contains invalid UTF-8 byte sequence.`);
  }
  if (text.length === 0 || text.charCodeAt(0) === 0xfeff) {
    throw new CallbackIntegrityError(`${label} must be valid UTF-8 JSON without BOM.`);
  }

  let pos = 0;
  const len = text.length;

  const skipWs = () => {
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
        pos += 1;
      } else {
        break;
      }
    }
  };

  const parseString = (): string => {
    if (text.charCodeAt(pos) !== 0x22) {
      throw new CallbackIntegrityError(`${label}: expected '"' at offset ${pos}.`);
    }
    pos += 1;
    let out = "";
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      if (ch === 0x22) {
        pos += 1;
        return out;
      }
      if (ch < 0x20) {
        throw new CallbackIntegrityError(`${label}: unescaped control char in string.`);
      }
      if (ch === 0x5c) {
        pos += 1;
        if (pos >= len) throw new CallbackIntegrityError(`${label}: unterminated escape.`);
        const esc = text[pos]!;
        pos += 1;
        switch (esc) {
          case '"': out += '"'; break;
          case "\\": out += "\\"; break;
          case "/": out += "/"; break;
          case "b": out += "\b"; break;
          case "f": out += "\f"; break;
          case "n": out += "\n"; break;
          case "r": out += "\r"; break;
          case "t": out += "\t"; break;
          case "u": {
            const hex = text.slice(pos, pos + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
              throw new CallbackIntegrityError(`${label}: invalid \\u escape.`);
            }
            pos += 4;
            const code = parseInt(hex, 16);
            if (code >= 0xd800 && code <= 0xdbff) {
              // High surrogate MUST be followed by valid low surrogate.
              if (text.slice(pos, pos + 2) !== "\\u") {
                throw new CallbackIntegrityError(`${label}: unpaired high surrogate.`);
              }
              const lowHex = text.slice(pos + 2, pos + 6);
              if (!/^[0-9a-fA-F]{4}$/.test(lowHex)) {
                throw new CallbackIntegrityError(`${label}: invalid low surrogate escape.`);
              }
              const low = parseInt(lowHex, 16);
              if (low < 0xdc00 || low > 0xdfff) {
                throw new CallbackIntegrityError(`${label}: invalid surrogate pair.`);
              }
              pos += 6;
              out += String.fromCharCode(code, low);
            } else if (code >= 0xdc00 && code <= 0xdfff) {
              throw new CallbackIntegrityError(`${label}: unpaired low surrogate.`);
            } else {
              out += String.fromCharCode(code);
            }
            break;
          }
          default:
            throw new CallbackIntegrityError(`${label}: invalid escape "\\${esc}".`);
        }
      } else {
        out += text[pos]!;
        pos += 1;
      }
    }
    throw new CallbackIntegrityError(`${label}: unterminated JSON string.`);
  };

  const parseNumber = (): StrictJsonValue => {
    const start = pos;
    if (text[pos] === "-") pos += 1;
    if (pos >= len) throw new CallbackIntegrityError(`${label}: invalid number.`);
    if (text[pos] === "0") {
      pos += 1;
    } else if (text[pos]! >= "1" && text[pos]! <= "9") {
      pos += 1;
      while (pos < len && text[pos]! >= "0" && text[pos]! <= "9") pos += 1;
    } else {
      throw new CallbackIntegrityError(`${label}: invalid number at offset ${start}.`);
    }
    if (text[pos] === ".") {
      pos += 1;
      if (pos >= len || text[pos]! < "0" || text[pos]! > "9") {
        throw new CallbackIntegrityError(`${label}: invalid fractional number.`);
      }
      while (pos < len && text[pos]! >= "0" && text[pos]! <= "9") pos += 1;
    }
    if (text[pos] === "e" || text[pos] === "E") {
      pos += 1;
      if (text[pos] === "+" || text[pos] === "-") pos += 1;
      if (pos >= len || text[pos]! < "0" || text[pos]! > "9") {
        throw new CallbackIntegrityError(`${label}: invalid exponent.`);
      }
      while (pos < len && text[pos]! >= "0" && text[pos]! <= "9") pos += 1;
    }
    const raw = text.slice(start, pos);
    const canonicalNum = canonicalizeStrictNumber(raw, label);
    return { kind: "number", raw, canonicalNum };
  };

  const parseValue = (depth: number): StrictJsonValue => {
    if (depth > MAX_JSON_DEPTH) {
      throw new CallbackIntegrityError(`${label}: JSON nesting exceeds limit (${MAX_JSON_DEPTH}).`);
    }
    skipWs();
    if (pos >= len) throw new CallbackIntegrityError(`${label}: unexpected end of JSON.`);
    const ch = text[pos]!;
    if (ch === "{") return parseObject(depth + 1);
    if (ch === "[") return parseArray(depth + 1);
    if (ch === '"') return { kind: "string", value: parseString() };
    if (ch === "-" || (ch >= "0" && ch <= "9")) return parseNumber();
    if (text.startsWith("true", pos)) { pos += 4; return { kind: "boolean", value: true }; }
    if (text.startsWith("false", pos)) { pos += 5; return { kind: "boolean", value: false }; }
    if (text.startsWith("null", pos)) { pos += 4; return { kind: "null" }; }
    throw new CallbackIntegrityError(`${label}: unexpected token at offset ${pos}.`);
  };

  const parseArray = (depth: number): StrictJsonValue => {
    pos += 1; // '['
    const items: StrictJsonValue[] = [];
    skipWs();
    if (text[pos] === "]") {
      pos += 1;
      return { kind: "array", items };
    }
    while (pos < len) {
      items.push(parseValue(depth));
      skipWs();
      if (text[pos] === ",") {
        pos += 1;
        continue;
      }
      if (text[pos] === "]") {
        pos += 1;
        return { kind: "array", items };
      }
      throw new CallbackIntegrityError(`${label}: expected ',' or ']' at offset ${pos}.`);
    }
    throw new CallbackIntegrityError(`${label}: unterminated array.`);
  };

  const parseObject = (
    depth: number
  ): Extract<StrictJsonValue, { readonly kind: "object" }> => {
    pos += 1; // '{'
    const entries: Array<readonly [string, StrictJsonValue]> = [];
    const seenKeys = new Set<string>();
    skipWs();
    if (text[pos] === "}") {
      pos += 1;
      return { kind: "object", entries };
    }
    while (pos < len) {
      skipWs();
      const key = parseString();
      if (seenKeys.has(key)) {
        throw new CallbackIntegrityError(`${label}: duplicate JSON key "${key}".`);
      }
      seenKeys.add(key);
      skipWs();
      if (text[pos] !== ":") {
        throw new CallbackIntegrityError(`${label}: expected ':' after key "${key}".`);
      }
      pos += 1;
      const val = parseValue(depth);
      entries.push([key, val]);
      skipWs();
      if (text[pos] === ",") {
        pos += 1;
        continue;
      }
      if (text[pos] === "}") {
        pos += 1;
        return { kind: "object", entries };
      }
      throw new CallbackIntegrityError(`${label}: expected ',' or '}' at offset ${pos}.`);
    }
    throw new CallbackIntegrityError(`${label}: unterminated object.`);
  };

  skipWs();
  if (text[pos] !== "{") {
    throw new CallbackIntegrityError(`${label} must be a JSON object.`);
  }
  const root = parseObject(1);
  skipWs();
  if (pos !== len) {
    throw new CallbackIntegrityError(`${label}: unexpected trailing characters at offset ${pos}.`);
  }
  return root;
}

function serializeStrictJson(value: StrictJsonValue): string {
  switch (value.kind) {
    case "null": return "null";
    case "boolean": return value.value ? "true" : "false";
    case "string": return JSON.stringify(value.value);
    case "number": return value.raw;
    case "array": return `[${value.items.map(serializeStrictJson).join(",")}]`;
    case "object":
      return `{${value.entries
        .map(([k, v]) => `${JSON.stringify(k)}:${serializeStrictJson(v)}`)
        .join(",")}}`;
  }
}

function canonicalStrictJson(value: StrictJsonValue): string {
  switch (value.kind) {
    case "null": return "null";
    case "boolean": return value.value ? "true" : "false";
    case "string": return JSON.stringify(value.value);
    case "number": return value.canonicalNum;
    case "array": return `[${value.items.map(canonicalStrictJson).join(",")}]`;
    case "object": {
      const sorted = [...value.entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return `{${sorted
        .map(([k, v]) => `${JSON.stringify(k)}:${canonicalStrictJson(v)}`)
        .join(",")}}`;
    }
  }
}

function isWellFormedUtf16(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= str.length) return false;
      const next = str.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function normalizeCommandIds(ids: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const id of ids) {
    if (typeof id !== "string" || id.trim().length === 0) {
      throw new CallbackIntegrityError("Delivered command IDs must be non-empty strings.");
    }
    if (!isWellFormedUtf16(id)) {
      throw new CallbackIntegrityError(
        "Delivered command ID contains an unpaired UTF-16 surrogate."
      );
    }
    unique.add(id);
  }
  return Array.from(unique).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function validateExistingDeliveredList(value: StrictJsonValue): void {
  if (value.kind !== "array") {
    throw new CallbackIntegrityError(`"${DELIVERED_FIELD}" in existing callback must be an array.`);
  }
  const seen = new Set<string>();
  for (const item of value.items) {
    if (item.kind !== "string" || item.value.trim().length === 0) {
      throw new CallbackIntegrityError(
        `Existing callback "${DELIVERED_FIELD}" contains invalid command ID.`
      );
    }
    if (seen.has(item.value)) {
      throw new CallbackIntegrityError(
        `Existing callback "${DELIVERED_FIELD}" contains duplicate command ID "${item.value}".`
      );
    }
    seen.add(item.value);
  }
}

/**
 * Publishes an immutable, write-once external callback payload so active push delivery and
 * passive status polling across rolling-config replicas ALWAYS observe identical bytes and SHA-256
 * (Ch08 §8.5).
 *
 * Key invariants:
 * - Snapshots `result` and `options.maxBytes` at entry BEFORE any `await` so caller mutations
 *   during async I/O cannot bypass verification.
 * - Strict RFC 8259 parsing rejects invalid UTF-8, duplicate keys, and unsafe >53-bit integers,
 *   preserving exact raw numeric lexemes during lossless serialization.
 * - On `putIfAbsent === "exists"`, reads and verifies the winning object against the base snapshot
 *   (never returning the losing replica's candidate bytes or accepting a tampered object).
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

  // Defensive entry snapshot BEFORE any `await`: immune to caller buffer/options mutation.
  const baseSnapshot = Uint8Array.from(result);
  const maxBytes = options?.maxBytes;
  const deliveredSnapshot = deliveredCommandIds !== undefined ? [...deliveredCommandIds] : undefined;

  if (maxBytes !== undefined) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new RangeError("options.maxBytes must be a positive safe integer.");
    }
    if (baseSnapshot.byteLength > maxBytes) {
      throw new CallbackIntegrityError(
        `Base result (${baseSnapshot.byteLength} bytes) exceeds maxBytes (${maxBytes}).`
      );
    }
  }

  const baseAst = parseStrictJsonObject(baseSnapshot, "Base result");
  if (baseAst.entries.some(([k]) => k === DELIVERED_FIELD)) {
    throw new CallbackIntegrityError(
      `Base result must not already include "${DELIVERED_FIELD}".`
    );
  }
  const canonicalBase = canonicalStrictJson(baseAst);

  let candidateBytes: Uint8Array;
  let deliveredListOmitted = false;

  if (deliveredSnapshot === undefined) {
    candidateBytes = Uint8Array.from(baseSnapshot);
  } else {
    const normalizedIds = normalizeCommandIds(deliveredSnapshot);
    const mergedAst: StrictJsonValue = {
      kind: "object",
      entries: [
        ...baseAst.entries,
        [
          DELIVERED_FIELD,
          {
            kind: "array",
            items: normalizedIds.map((id) => ({ kind: "string", value: id })),
          },
        ],
      ],
    };
    const encoded = Buffer.from(serializeStrictJson(mergedAst), "utf8");
    // Self-check round-trip: NEVER allow freezeCallback to write bytes its own reader would reject.
    parseStrictJsonObject(encoded, "Candidate callback");
    if (maxBytes !== undefined && encoded.byteLength > maxBytes) {
      // Fail-safe fallback: publish exact base result rather than exceeding receiver payload cap.
      candidateBytes = Uint8Array.from(baseSnapshot);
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
  const existingSnapshot = Uint8Array.from(existing);
  if (maxBytes !== undefined && existingSnapshot.byteLength > maxBytes) {
    throw new CallbackIntegrityError(
      `Existing callback (${existingSnapshot.byteLength} bytes) exceeds maxBytes (${maxBytes}).`
    );
  }

  const exactMatch =
    existingSnapshot.byteLength === baseSnapshot.byteLength &&
    Buffer.compare(existingSnapshot, baseSnapshot) === 0;
  if (!exactMatch) {
    const existingAst = parseStrictJsonObject(existingSnapshot, "Existing callback");
    const deliveredEntry = existingAst.entries.find(([k]) => k === DELIVERED_FIELD);
    if (deliveredEntry) {
      validateExistingDeliveredList(deliveredEntry[1]);
    }
    const existingBaseAst: StrictJsonValue = {
      kind: "object",
      entries: existingAst.entries.filter(([k]) => k !== DELIVERED_FIELD),
    };
    if (canonicalStrictJson(existingBaseAst) !== canonicalBase) {
      throw new CallbackIntegrityError(
        `Existing callback at "${key}" does not match base result payload.`
      );
    }
  }

  return {
    key,
    body: Uint8Array.from(existingSnapshot),
    sha256: sha256Hex(existingSnapshot),
    status: "existing",
  };
}
