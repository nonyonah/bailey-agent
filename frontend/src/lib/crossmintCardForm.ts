/**
 * The vault's own card form, hosted in its iframe, spoken to directly.
 *
 * The React SDK starts its handshake the moment the iframe is mounted and gives
 * up after ten seconds; the vault's page only listens for it for ten seconds
 * after its own scripts start. On a slow connection the page arrives after both
 * windows closed, so the form shows and typing works but Save always answers
 * "The payment method component did not answer." Here the handshake is retried
 * until the vault's page answers, however long it takes to load.
 */
const HANDSHAKE_RETRY_MS = 250;
const CONNECT_TIMEOUT_MS = 20_000;
const SUBMIT_TIMEOUT_MS = 60_000;

export interface CrossmintCardBillingAddress {
  country?: string;
  line1?: string;
  line2?: string;
  city?: string;
  stateOrRegion?: string;
  postalCode?: string;
}

export interface CrossmintCardPaymentMethod {
  type: string;
  paymentMethodId: string;
  card?: {
    brand?: string;
    last4?: string;
    expiration?: { month?: string; year?: string };
    billing?: { name?: string; address?: CrossmintCardBillingAddress };
  };
}

export interface CrossmintCardChange {
  mode: "new" | "existing";
  empty: boolean;
  complete: boolean;
}

export type CrossmintCardSubmitResult =
  | { status: "selected"; paymentMethod: CrossmintCardPaymentMethod }
  | { status: "saved"; paymentMethod: CrossmintCardPaymentMethod }
  | { status: "invalid"; code: string; message: string }
  | { status: "failed"; code: string; message: string }
  | { status: "unavailable"; code: string; message: string }
  | { status: "superseded"; message: string };

export interface CrossmintCardFormUrlInput {
  clientKey: string;
  jwt: string;
  appearance?: unknown;
  defaultValues?: { billingDetails?: { address?: { country?: string } } };
}

const randomId = (): string => {
  const bytes = new Uint8Array(13);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => (byte % 36).toString(36)).join("");
};

/** The URL the vault serves its card form on, with the same parameters the SDK sends. */
export function crossmintCardFormUrl(input: CrossmintCardFormUrlInput): string {
  const base = input.clientKey.startsWith("ck_staging_") ? "https://staging.crossmint.com" : "https://www.crossmint.com";
  const params = new URLSearchParams();
  params.append("allowedModes", JSON.stringify(["new"]));
  params.append("fields", JSON.stringify({ billingDetails: { address: true } }));
  if (input.defaultValues !== undefined) params.append("defaultValues", JSON.stringify(input.defaultValues));
  if (input.appearance !== undefined) params.append("appearance", JSON.stringify(input.appearance));
  params.append("hideSubmitButton", "true");
  params.append("hostShowsSubmitErrors", "true");
  params.append("apiKey", input.clientKey);
  params.append("sdkMetadata", JSON.stringify({ name: "@crossmint/client-sdk-react-ui", version: "5.7.2" }));
  params.append("jwt", input.jwt);
  return `${base}/sdk/unstable/payment-method-management?${params.toString()}`;
}

export interface CrossmintCardFormHandlers {
  onReady?: () => void;
  onChange?: (change: CrossmintCardChange) => void;
  onSelected?: (paymentMethod: CrossmintCardPaymentMethod) => void;
  onHeight?: (height: number) => void;
}

export class CrossmintCardForm {
  #iframe: HTMLIFrameElement;
  #origin: string;
  #handlers: CrossmintCardFormHandlers;
  #retry: number | null = null;
  #connected = false;
  #connectWaiters: Array<() => void> = [];
  #pendingSubmit: { id: string; promise: Promise<CrossmintCardSubmitResult>; settle: (result: CrossmintCardSubmitResult) => void } | null = null;
  #onMessage: (event: MessageEvent) => void;
  #onLoad: () => void;

  constructor(iframe: HTMLIFrameElement, handlers: CrossmintCardFormHandlers) {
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
        console.info("[CrossmintCardForm] connected to the card vault");
        for (const done of this.#connectWaiters.splice(0)) done();
        return;
      }
      case "payment-method:ready":
        this.#handlers.onReady?.();
        return;
      case "payment-method:change":
        if (typeof data.mode === "string" && typeof data.complete === "boolean") {
          this.#handlers.onChange?.({
            mode: data.mode === "existing" ? "existing" : "new",
            empty: data.empty === true,
            complete: data.complete,
          });
        }
        return;
      case "payment-method:selected":
        this.#handlers.onSelected?.(data as unknown as CrossmintCardPaymentMethod);
        return;
      case "payment-method:result": {
        const requestId = data.requestId;
        const result = data.result as CrossmintCardSubmitResult | undefined;
        if (typeof requestId === "string" && result !== undefined && this.#pendingSubmit?.id === requestId) {
          this.#pendingSubmit.settle(result);
        }
        return;
      }
      case "ui:height.changed":
        if (typeof data.height === "number" && Number.isFinite(data.height)) this.#handlers.onHeight?.(data.height);
        return;
      default:
        return;
    }
  }

  /** Save the card the person filled in; a second call while one is in flight shares its answer. */
  submit(): Promise<CrossmintCardSubmitResult> {
    if (this.#pendingSubmit !== null) return this.#pendingSubmit.promise;
    const id = randomId();
    let settle: (result: CrossmintCardSubmitResult) => void = () => {};
    const promise = new Promise<CrossmintCardSubmitResult>((resolve) => {
      let done = false;
      let timer = 0;
      settle = (result) => {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        if (this.#pendingSubmit?.id === id) this.#pendingSubmit = null;
        resolve(result);
      };
      timer = window.setTimeout(
        () =>
          settle({
            status: "unavailable",
            code: "timeout",
            message: "The payment method component did not answer in time. The payment method may still have been saved: submitting again returns it if it was.",
          }),
        SUBMIT_TIMEOUT_MS,
      );
      void this.#whenConnected(CONNECT_TIMEOUT_MS).then((connected) => {
        if (done) return;
        if (!connected) {
          settle({
            status: "unavailable",
            code: "not_ready",
            message: "The payment method component did not answer. Please try again.",
          });
          return;
        }
        this.#post({ event: "payment-method:submit", data: { requestId: id, billingDetails: undefined } });
      });
    });
    this.#pendingSubmit = { id, promise, settle };
    return promise;
  }

  destroy(): void {
    window.removeEventListener("message", this.#onMessage);
    this.#iframe.removeEventListener("load", this.#onLoad);
    this.#stopHandshake();
    this.#pendingSubmit?.settle({ status: "superseded", message: "The payment method component changed. Please submit again." });
    this.#pendingSubmit = null;
  }
}
