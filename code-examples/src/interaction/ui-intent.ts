import { randomUUID } from "node:crypto";

export interface UiDialogOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/**
 * Portable UI intent port (inspired by Pi's ExtensionUIContext):
 * extensions and tools emit semantic intents, never terminal escape codes or React pixels.
 */
export interface UiIntentPort {
  readonly hasUI: boolean;
  confirm(title: string, message: string, options?: UiDialogOptions): Promise<boolean>;
  select(title: string, choices: readonly string[], options?: UiDialogOptions): Promise<string | null>;
  input(title: string, placeholder?: string, options?: UiDialogOptions): Promise<string | null>;
  notify(message: string, level?: "info" | "warning" | "error"): void;
}

/**
 * Headless / CI fail-closed adapter: NEVER auto-approves confirmations when no human UI is attached.
 */
export class HeadlessUiIntentAdapter implements UiIntentPort {
  readonly hasUI = false;
  readonly notifications: Array<{ readonly level: string; readonly message: string }> = [];

  async confirm(_title: string, _message: string, _options?: UiDialogOptions): Promise<boolean> {
    return false;
  }

  async select(_title: string, _choices: readonly string[], _options?: UiDialogOptions): Promise<string | null> {
    return null;
  }

  async input(_title: string, _placeholder?: string, _options?: UiDialogOptions): Promise<string | null> {
    return null;
  }

  notify(message: string, level: "info" | "warning" | "error" = "info"): void {
    this.notifications.push({ level, message });
  }
}

export type JsonlRpcUiRequest =
  | { readonly type: "extension_ui_request"; readonly id: string; readonly method: "confirm"; readonly title: string; readonly message: string }
  | { readonly type: "extension_ui_request"; readonly id: string; readonly method: "select"; readonly title: string; readonly options: readonly string[] }
  | { readonly type: "extension_ui_request"; readonly id: string; readonly method: "input"; readonly title: string; readonly placeholder?: string }
  | { readonly type: "extension_ui_request"; readonly id: string; readonly method: "notify"; readonly message: string; readonly notifyType: "info" | "warning" | "error" }
  | { readonly type: "extension_ui_close"; readonly id: string; readonly reason: "aborted" | "timed_out" };

export type JsonlRpcUiResponse =
  | { readonly type: "extension_ui_response"; readonly id: string; readonly confirmed: boolean }
  | { readonly type: "extension_ui_response"; readonly id: string; readonly value: string }
  | { readonly type: "extension_ui_response"; readonly id: string; readonly cancelled: true };

interface PendingDialogEntry {
  readonly method: "confirm" | "select" | "input";
  readonly choices?: readonly string[];
  readonly resolve: (res: JsonlRpcUiResponse) => void;
  readonly cleanup: () => void;
}

/**
 * Bidirectional JSONL RPC UI adapter with runtime payload validation, AbortSignal/timeout
 * host close notification, and clean error rollback when `emitLine` fails.
 */
export class JsonlRpcUiIntentAdapter implements UiIntentPort {
  readonly hasUI = true;
  private readonly pending = new Map<string, PendingDialogEntry>();

  constructor(private readonly emitLine: (line: string) => void) {}

  pendingCount(): number {
    return this.pending.size;
  }

  /**
   * Runtime-validated response handler: rejects null, wrong message types, non-boolean `confirmed`,
   * ambiguous `{ cancelled: true, confirmed: true }`, and out-of-set `select` choices fail-closed.
   */
  handleResponse(raw: unknown): boolean {
    if (!raw || typeof raw !== "object") return false;
    const obj = raw as Record<string, unknown>;
    if (obj.type !== "extension_ui_response" || typeof obj.id !== "string") return false;
    const entry = this.pending.get(obj.id);
    if (!entry) return false;

    const hasCancelled = Object.hasOwn(obj, "cancelled");
    const hasConfirmed = Object.hasOwn(obj, "confirmed");
    const hasValue = Object.hasOwn(obj, "value");

    if (hasCancelled) {
      if (obj.cancelled !== true || hasConfirmed || hasValue) return false;
      this.pending.delete(obj.id);
      entry.cleanup();
      entry.resolve({ type: "extension_ui_response", id: obj.id, cancelled: true });
      return true;
    }

    if (entry.method === "confirm") {
      if (!hasConfirmed || hasValue || typeof obj.confirmed !== "boolean") return false;
      this.pending.delete(obj.id);
      entry.cleanup();
      entry.resolve({ type: "extension_ui_response", id: obj.id, confirmed: obj.confirmed });
      return true;
    }

    if (entry.method === "select") {
      if (!hasValue || hasConfirmed || typeof obj.value !== "string") return false;
      if (!entry.choices || !entry.choices.includes(obj.value)) return false;
      this.pending.delete(obj.id);
      entry.cleanup();
      entry.resolve({ type: "extension_ui_response", id: obj.id, value: obj.value });
      return true;
    }

    // input
    if (!hasValue || hasConfirmed || typeof obj.value !== "string") return false;
    this.pending.delete(obj.id);
    entry.cleanup();
    entry.resolve({ type: "extension_ui_response", id: obj.id, value: obj.value });
    return true;
  }

  private emitCloseBestEffort(id: string, reason: "aborted" | "timed_out"): void {
    try {
      this.emitLine(JSON.stringify({ type: "extension_ui_close", id, reason } satisfies JsonlRpcUiRequest));
    } catch {
      // Closing notification is best-effort on already-closed streams.
    }
  }

  private requestDialog(
    payload: Extract<JsonlRpcUiRequest, { method: "confirm" | "select" | "input" }>,
    options?: UiDialogOptions
  ): Promise<JsonlRpcUiResponse> {
    if (options?.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
      return Promise.reject(new RangeError("timeoutMs must be a positive finite number when provided"));
    }
    if (options?.signal?.aborted) {
      return Promise.resolve({ type: "extension_ui_response", id: payload.id, cancelled: true });
    }
    return new Promise<JsonlRpcUiResponse>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        if (!this.pending.delete(payload.id)) return;
        cleanup();
        this.emitCloseBestEffort(payload.id, "aborted");
        resolve({ type: "extension_ui_response", id: payload.id, cancelled: true });
      };
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        options?.signal?.removeEventListener("abort", onAbort);
      };
      if (options?.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          if (!this.pending.delete(payload.id)) return;
          cleanup();
          this.emitCloseBestEffort(payload.id, "timed_out");
          resolve({ type: "extension_ui_response", id: payload.id, cancelled: true });
        }, options.timeoutMs);
      }
      options?.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(payload.id, {
        method: payload.method,
        choices: payload.method === "select" ? [...payload.options] : undefined,
        resolve,
        cleanup,
      });
      try {
        this.emitLine(JSON.stringify(payload));
      } catch (err) {
        this.pending.delete(payload.id);
        cleanup();
        // Best-effort close signal in case the host observed a partial/committed request before throw.
        this.emitCloseBestEffort(payload.id, "aborted");
        reject(err);
      }
    });
  }

  async confirm(title: string, message: string, options?: UiDialogOptions): Promise<boolean> {
    const id = randomUUID();
    const res = await this.requestDialog(
      { type: "extension_ui_request", id, method: "confirm", title, message },
      options
    );
    return "confirmed" in res && typeof res.confirmed === "boolean" ? res.confirmed : false;
  }

  async select(
    title: string,
    choices: readonly string[],
    options?: UiDialogOptions
  ): Promise<string | null> {
    const id = randomUUID();
    const res = await this.requestDialog(
      { type: "extension_ui_request", id, method: "select", title, options: [...choices] },
      options
    );
    return "value" in res ? res.value : null;
  }

  async input(
    title: string,
    placeholder?: string,
    options?: UiDialogOptions
  ): Promise<string | null> {
    const id = randomUUID();
    const res = await this.requestDialog(
      { type: "extension_ui_request", id, method: "input", title, placeholder },
      options
    );
    return "value" in res ? res.value : null;
  }

  notify(message: string, level: "info" | "warning" | "error" = "info"): void {
    this.emitLine(
      JSON.stringify({
        type: "extension_ui_request",
        id: randomUUID(),
        method: "notify",
        message,
        notifyType: level,
      } satisfies JsonlRpcUiRequest)
    );
  }
}
