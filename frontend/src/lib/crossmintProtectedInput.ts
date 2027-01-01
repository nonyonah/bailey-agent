/**
 * The vault's own protected field (a one-time code, a password), hosted in its
 * iframe, spoken to directly.
 *
 * Same reason as the card form: the React SDK starts its handshake the moment
 * the iframe is mounted and gives up after ten seconds, while the vault's page
 * only listens for ten seconds after its own scripts start. On a slow connection
 * the page arrives after both windows closed, so the field never appears. Here
 * the handshake is retried until the vault's page answers, however long it takes
 * to load.
 *
 * The value typed into the field goes straight to the vault: this host only
 * ever holds the reference (`protectedInputId`) the vault returns for it.
 */
const HANDSHAKE_RETRY_MS = 250;
const CONNECT_TIMEOUT_MS = 20_000;
const COLLECT_TIMEOUT_MS = 45_000;

export interface CrossmintProtectedField {
  key: string;
  label: string;
  required: boolean;
  handling: "protected";
  input:
    | {
        kind: "text";
        multiline?: false;
        placeholder?: string;
        display?: "masked";
        autoComplete?: string;
        inputMode?: string;
      }
    | { kind: "number" | "integer" };
}

export type ProtectedInputCollectionResult =
  | { status: "collected"; input: { protectedInputId: string } }
  | { status: "invalid" | "unavailable"; code: string; message: string }
  | { status: "superseded"; message: string };

const randomId = (): string => {
  const bytes = new Uint8Array(13);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => (byte % 36).toString(36)).join("");
};

/** The URL the vault serves its protected field on, with the same parameters the SDK sends. */
export function crossmintProtectedInputUrl(input: {
  clientKey: string;
  field: CrossmintProtectedField;
  appearance?: unknown;
}): string {
  const base = input.clientKey.startsWith("ck_staging_") ? "https://staging.crossmint.com" : "https://www.crossmint.com";
  const field = {
    key: input.field.key,
    label: input.field.label,
    required: input.field.required,
    handling: input.field.handling,
    input: input.field.input,
  };
  const params = new URLSearchParams();
  params.append("field", JSON.stringify(field));
  if (input.appearance !== undefined) params.append("appearance", JSON.stringify(input.appearance));
  if (typeof window !== "undefined") params.set("targetOrigin", window.location.origin);
  return `${base}/sdk/unstable/protected-input?${params.toString()}`;
}

export interface CrossmintProtectedInputHandlers {
  onReady?: () => void;
  onHeight?: (height: number) => void;
}

export class CrossmintProtectedInputHost {
  #iframe: HTMLIFrameElement;
  #origin: string;
  #handlers: CrossmintProtectedInputHandlers;
  #retry: number | null = null;
  #connected = false;
  #state = { disabled: false, invalid: false };
  #connectWaiters: Array<() => void> = [];
  #pending: { id: string; promise: Promise<ProtectedInputCollectionResult>; settle: (result: ProtectedInputCollectionResult) => void } | null = null;
  #onMessage: (event: MessageEvent) => void;
  #onLoad: () => void;

  constructor(iframe: HTMLIFrameElement, handlers: CrossmintProtectedInputHandlers = {}) {
    this.#iframe = iframe;
    this.#origin = new URL(iframe.src).origin;
    this.#handlers = handlers;
    this.#onMessage = (event) => this.#receive(event);
    this.#onLoad = () => this.#startHandshake();
    window.addEventListener("message", this.#onMessage);
    iframe.addEventListener("load", this.#onLoad);
    this.#startHandshake();
  }

  /** Ask the vault's page to connect until it answers; a reloaded iframe starts a fresh ask. */
  #startHandshake(): void {
    if (this.#connected || this.#retry !== null) return;
    const ping = () => this.#post({ event: "handshakeRequest", data: { requestVerificationId: randomId() } });
    ping();
    this.#retry = window.setInterval(ping, HANDSHAKE_RETRY_MS);
  }

  #stopHandshake(): void {
    if (this.#retry === null) return;
    window.clearInterval(this.#retry);
    this.#retry = null;
  }

  #post(payload: unknown): void {
    try {
      this.#iframe.contentWindow?.postMessage(payload, this.#origin);
    } catch {
      // The iframe is still on its first blank document; the next retry reaches it once the vault page loads.
    }
  }

  #whenConnected(timeoutMs: number): Promise<boolean> {
    if (this.#connected) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const timer = window.setTimeout(() => {
        if (done) return;
        done = true;
        resolve(false);
      }, timeoutMs);
      this.#connectWaiters.push(() => {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        resolve(true);
      });
    });
  }

  #receive(event: MessageEvent): void {
    if (event.source !== this.#iframe.contentWindow || event.origin !== this.#origin) return;
    const payload = event.data as { event?: unknown; data?: unknown } | null;
    if (payload === null || typeof payload !== "object" || typeof payload.event !== "string") return;
    const data = (payload.data ?? {}) as Record<string, unknown>;
    switch (payload.event) {
      case "handshakeResponse": {
        if (this.#connected) return;
        const id = data.requestVerificationId;
        if (typeof id !== "string" || id === "") return;
        this.#connected = true;
        this.#stopHandshake();
        this.#post({ event: "handshakeComplete", data: { requestVerificationId: id } });
        this.#post({ event: "protected-input:reset", data: {} });
        this.#post({ event: "protected-input:state", data: { disabled: this.#state.disabled, invalid: this.#state.invalid } });
        for (const done of this.#connectWaiters.splice(0)) done();
        this.#handlers.onReady?.();
        return;
      }
      case "ui:height.changed":
        if (typeof data.height === "number" && Number.isFinite(data.height)) this.#handlers.onHeight?.(data.height);
        return;
      case "protected-input:result": {
        const requestId = data.requestId;
        const result = data.result as ProtectedInputCollectionResult | undefined;
        if (typeof requestId === "string" && result !== undefined && this.#pending?.id === requestId) {
          this.#pending.settle(result);
        }
        return;
      }
      default:
        return;
    }
  }

  /** Show the field as busy or wrong, without touching what the person typed. */
  setState(state: { disabled: boolean; invalid: boolean }): void {
    this.#state = state;
    if (this.#connected) this.#post({ event: "protected-input:state", data: state });
  }

  /**
   * Ask the vault to validate the typed value and register it. The answer is a
   * reference, never the value: the vault keeps the value itself.
   */
  collect(jwt: string, apiKey: string, expiresAt?: string): Promise<ProtectedInputCollectionResult> {
    if (this.#pending !== null) return this.#pending.promise;
    const id = randomId();
    let settle: (result: ProtectedInputCollectionResult) => void = () => {};
    const promise = new Promise<ProtectedInputCollectionResult>((resolve) => {
      let done = false;
      let timer = 0;
      settle = (result) => {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        if (this.#pending?.id === id) this.#pending = null;
        resolve(result);
      };
      timer = window.setTimeout(
        () =>
          settle({
            status: "unavailable",
            code: "timeout",
            message: "The secure field did not answer in time. Try again in a moment.",
          }),
        COLLECT_TIMEOUT_MS,
      );
      void this.#whenConnected(CONNECT_TIMEOUT_MS).then((connected) => {
        if (done) return;
        if (!connected) {
          settle({
            status: "unavailable",
            code: "not_ready",
            message: "The secure field did not answer. Wait a moment and try again, or reload the page.",
          });
          return;
        }
        this.#post({
          event: "protected-input:collect",
          data: { requestId: id, jwt, apiKey, ...(expiresAt === undefined ? {} : { expiresAt }) },
        });
      });
    });
    this.#pending = { id, promise, settle };
    return promise;
  }

  destroy(): void {
    window.removeEventListener("message", this.#onMessage);
    this.#iframe.removeEventListener("load", this.#onLoad);
    this.#stopHandshake();
    this.#pending?.settle({ status: "superseded", message: "The secure field changed. Enter the code again." });
    this.#pending = null;
  }
}
