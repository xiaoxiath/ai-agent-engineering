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
  | { readonly type: "extension_ui_request"; readonly id: string; readonly method: "notify"; readonly message: string; readonly notifyType: "info" | "warning" | "error" };

export type JsonlRpcUiResponse =
  | { readonly type: "extension_ui_response"; readonly id: string; readonly confirmed: boolean }
  | { readonly type: "extension_ui_response"; readonly id: string; readonly value: string }
  | { readonly type: "extension_ui_response"; readonly id: string; readonly cancelled: true };

/**
 * Bidirectional JSONL RPC UI adapter with AbortSignal & timeout cleanup
 * so aborted runs never leave dangling zombie dialogs on the host client.
 */
export class JsonlRpcUiIntentAdapter implements UiIntentPort {
  readonly hasUI = true;
  private readonly pending = new Map<
    string,
    {
      readonly resolve: (res: JsonlRpcUiResponse) => void;
      readonly cleanup: () => void;
    }
  >();

  constructor(private readonly emitLine: (line: string) => void) {}

  pendingCount(): number {
    return this.pending.size;
  }

  handleResponse(response: JsonlRpcUiResponse): boolean {
    const entry = this.pending.get(response.id);
    if (!entry) return false;
    this.pending.delete(response.id);
    entry.cleanup();
    entry.resolve(response);
    return true;
  }

  private requestDialog(
    payload: Exclude<JsonlRpcUiRequest, { method: "notify" }>,
    options?: UiDialogOptions
  ): Promise<JsonlRpcUiResponse> {
    if (options?.signal?.aborted) {
      return Promise.resolve({ type: "extension_ui_response", id: payload.id, cancelled: true });
    }
    return new Promise<JsonlRpcUiResponse>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        if (!this.pending.delete(payload.id)) return;
        cleanup();
        resolve({ type: "extension_ui_response", id: payload.id, cancelled: true });
      };
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        options?.signal?.removeEventListener("abort", onAbort);
      };
      if (options?.timeoutMs !== undefined && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!this.pending.delete(payload.id)) return;
          cleanup();
          resolve({ type: "extension_ui_response", id: payload.id, cancelled: true });
        }, options.timeoutMs);
      }
      options?.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(payload.id, { resolve, cleanup });
      this.emitLine(JSON.stringify(payload));
    });
  }

  async confirm(title: string, message: string, options?: UiDialogOptions): Promise<boolean> {
    const id = randomUUID();
    const res = await this.requestDialog(
      { type: "extension_ui_request", id, method: "confirm", title, message },
      options
    );
    return "confirmed" in res ? res.confirmed : false;
  }

  async select(
    title: string,
    choices: readonly string[],
    options?: UiDialogOptions
  ): Promise<string | null> {
    const id = randomUUID();
    const res = await this.requestDialog(
      { type: "extension_ui_request", id, method: "select", title, options: choices },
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
