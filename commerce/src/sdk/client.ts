/** A typed client for the v1 API. No state, no retries that could double-buy. */

export interface Money {
  readonly amount: string;
  readonly currency: string;
}

export interface ApiErrorBody {
  readonly error: string;
  readonly message: string;
  readonly status: number;
  /** Whatever the API sends beside the message, such as an approval_url. */
  readonly [extra: string]: unknown;
}

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  /** Whatever else the API sent with the refusal, such as an approval_url. */
  readonly details: Record<string, unknown>;
  constructor(body: ApiErrorBody) {
    super(body.message);
    this.name = 'ApiError';
    this.code = body.error;
    this.status = body.status;
    const { error: _error, message: _message, status: _status, ...rest } = body;
    this.details = rest;
  }
}

/** A store order paid with the card its person stored in the vault. */
export interface VaultPaymentView {
  order_id: string;
  status: string;
  authorization_id: string | null;
  approval_url?: string | null;
  /** When the vault has no card for the person yet: where they add one. */
  add_card_url?: string | null;
  /** When the store needs the person's identity verified: the page that finishes it. */
  verification_url?: string | null;
  /** Where that verification stands: actionable, pending, rejected or unknown. */
  kyc_status?: string | null;
  /** card_allowance is the card network's own check; identity is KYC; one_time_code is the store's bank asking for a code. */
  verification_kind?: 'card_allowance' | 'identity' | 'one_time_code' | null;
  /** The state to show beside the link. */
  verification_state?: string | null;
  order_intent_id?: string | null;
  amount_display?: string | null;
  expires_at?: string | null;
  charged_amount?: number | null;
  charged_kind?: string | null;
  reason?: string | null;
  already?: boolean;
  /** The store's own order number, when the vault paid the store through its API. */
  merchant_order_ref?: string | null;
  /** What the store said, when it said anything. */
  reply?: string | null;
  /** The fields the store's checkout asked for, when it waits on the person's answers. */
  fields?: unknown[];
  /** The keys of those fields, as the store named them. */
  missing_fields?: string[];
  /** The store's own question, when it asked one. */
  question?: string | null;
  /** True when the store's checkout rejected the card payment and asked how to proceed. */
  payment_declined?: boolean;
  /** The store's own words for the rejected payment. */
  decline_message?: string | null;
  /** The choices the checkout offered after rejecting the card, by value and label. */
  choices?: Array<{ value: string; label: string }>;
  /** The store's own page, for a person who would rather pay there themselves. */
  handoff_url?: string | null;
  /** A message for the person, ready to send as it stands. */
  say_this?: string | null;
  /** The store's checkout run, when it is still open. */
  run_id?: string | null;
  /** The store's checkout question a one-time code answers. */
  request_id?: string | null;
  /** When that question expires, ISO 8601. */
  request_expires_at?: string | null;
  next_step: string;
}

export interface ClientOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly fetchImpl?: typeof fetch;
  /** Sets X-Client. The SDK sets `sdk`, the MCP server sets `mcp`, Bailey sets `bailey`. */
  readonly client?: 'sdk' | 'mcp' | 'bailey';
}

export interface SearchItem {
  readonly id: string;
  readonly merchant: string;
  readonly title: string;
  readonly price: Money;
  /** The store's own price when it was converted into the person's money. */
  readonly price_original?: Money;
  readonly image: string;
  readonly url: string;
}

export interface QuoteView {
  readonly quote_id: string;
  readonly merchant: string;
  readonly title: string;
  readonly quantity: number;
  readonly unit_price: Money;
  readonly subtotal: Money;
  readonly fees: { readonly delivery: Money; readonly service: Money; readonly other: readonly Money[] };
  readonly delivery: string;
  readonly total: Money;
  /** The same total in naira at the market rate, when the store prices in dollars. */
  readonly total_local?: Money;
  /** Naira per dollar the local total was converted at. */
  readonly fx_rate?: number;
  readonly total_is_final: boolean;
  readonly payment_method: string;
  readonly mode: 'handoff' | 'browser';
  /** The ways this store can be paid, named for who pays rather than for the code. */
  readonly payment_modes?: ReadonlyArray<{
    readonly mode: 'handoff' | 'browser';
    readonly name: string;
    readonly who_pays: 'you' | 'Bailey';
    readonly one_liner: string;
    readonly you_need: string;
    readonly how_it_ends: string;
  }>;
  /** A sentence offering them, ready to send as it stands. */
  readonly say_this?: string;
  /** Which way this one is being paid, said plainly. */
  readonly paying?: string;
  readonly expires_at: string;
  /** Set when the store's checkout is still preparing: quote again with the same item and delivery (or run_id). */
  readonly pending?: boolean;
  readonly run_id?: string;
  readonly status?: string;
  readonly next_step?: string;
}

export interface OrderView {
  /** Which way this is being paid, said plainly. */
  readonly paying?: string;
  readonly order_id: string;
  readonly status: string;
  readonly merchant: string;
  readonly title: string;
  readonly quantity: number;
  readonly total: Money;
  readonly approval_required: boolean;
  readonly approved: boolean;
  readonly receipt: string | null;
  readonly updated_at: string;
  readonly approval_url?: string;
  /** The store's own cart page, when the cart is filled for the person to pay. */
  readonly cart_url?: string;
  /** The store's own payment option this order is being paid with. */
  readonly payment_method?: string;
  /** Present when a person's repeat grant covered this order's approval. */
  readonly repeat_grant?: RepeatGrantView;
  readonly next_step?: string;
}

/** A person's explicit permission for their agent to repeat one purchase. */
export interface RepeatGrantView {
  readonly grant_id: string;
  readonly status: 'pending_approval' | 'active' | 'ended' | 'revoked';
  readonly merchant: string;
  readonly item_id: string;
  readonly title: string;
  readonly quantity: number;
  readonly max_per_order: Money;
  readonly max_runs: number;
  readonly runs_used: number;
  readonly runs_left: number;
  readonly expires_at: string;
  readonly approved_at: string | null;
  readonly summary: string;
  readonly approval_url?: string;
  readonly terms?: unknown;
  readonly next_step?: string;
}

/** The tokenized-stock catalogue plus the rules this deployment enforces. */
export interface StockCatalogueView {
  readonly network: 'sepolia' | 'mainnet';
  readonly enabled: boolean;
  readonly hard_cap: Money;
  readonly limits: {
    readonly per_buy: Money;
    readonly weekly: Money;
    readonly symbols: readonly string[];
    readonly slippage_bps: number;
  };
  /** Coinbase's own Base registry, when that rail was listed. */
  readonly chain?: Record<string, unknown> | null;
  readonly stocks?: ReadonlyArray<{
    readonly symbol: string;
    readonly name: string;
    readonly address: string;
    readonly decimals: number;
    readonly chain: 'base';
  }>;
  /** The Solana rail: CoinGecko's catalogue, its mints and the gate a buy has to pass. */
  readonly solana?: {
    readonly source: 'coingecko';
    readonly gate: { readonly min_pool_usd: number; readonly max_impact_pct: number };
    /** Present when CoinGecko could not be read, so an empty list is never mistaken for "no stocks". */
    readonly error?: string;
    readonly stocks: ReadonlyArray<{
      readonly id: string;
      readonly symbol: string;
      readonly name: string;
      readonly mint: string;
      readonly price_usd: number | null;
      readonly market_cap_usd: number | null;
      readonly volume_24h_usd: number | null;
      readonly ath_usd: number | null;
      readonly ath_change_pct: number | null;
      readonly chain: 'solana';
    }>;
  };
}

export interface PersonLimitsView {
  buy_per_usd: string;
  buy_weekly_usd: string;
  send_usdc: string;
  shop_per_order: string;
  send_eth: string;
  send_sol: string;
  updated_at: number | null;
}

export interface LimitFieldView {
  key: keyof PersonLimitsView;
  label: string;
  help: string;
  floor: string;
  ceiling: string;
  step: string;
  unit: string;
}

export interface BalanceRead {
  chain: 'base' | 'solana';
  address: string | null;
  native_symbol: string;
  native: string | null;
  usdc: string | null;
  read_on: 'mainnet';
  error: string | null;
}

export interface StockSendView {
  sent: boolean;
  mock: boolean;
  chain: 'base' | 'solana';
  asset: 'usdc' | 'native';
  to: string;
  amount: string;
  symbol: string;
  from: string;
  signature: string | null;
  explorer: string | null;
  reason: string | null;
}

export interface StockBuyView {
  readonly buy: {
    readonly id: string;
    readonly symbol: string;
    readonly network: 'sepolia' | 'mainnet';
    readonly chain?: 'base' | 'solana';
    readonly spent: string;
    readonly received: string;
    readonly txHash: string;
    readonly explorerUrl: string | null;
    readonly mock: boolean;
  };
  readonly next_step: string;
}

export interface StockRuleView {
  readonly kind: 'always' | 'dip';
  readonly dipPct?: number;
  readonly windowDays?: number;
  readonly minSamples?: number;
}

export interface StockPlanView {
  readonly id: string;
  readonly symbol: string;
  readonly amount: string;
  readonly frequency: 'daily' | 'weekly';
  /** How the plan is described, e.g. "only 3% under its 7-day average". */
  readonly rule: string;
  readonly rule_detail: StockRuleView;
  readonly active: boolean;
  readonly next_run_at: string;
  readonly created_at: string;
}

export interface StockPositionView {
  readonly symbol: string;
  readonly tokens: string;
  readonly cost: string;
  readonly price: string | null;
  readonly value: string | null;
  readonly unrealized_pnl: string | null;
  readonly unrealized_pct: number | null;
}

export interface StockPortfolioView {
  readonly positions: readonly StockPositionView[];
  readonly total_cost: string;
  readonly total_value: string | null;
  readonly unrealized_pnl: string | null;
  readonly unrealized_pct: number | null;
  readonly week: { readonly spent: string; readonly limit: string; readonly remaining: string };
  readonly summary: string;
}

export interface StockPlansView {
  readonly plans: readonly StockPlanView[];
  readonly summary: string;
}

export interface DeliveryReadView {
  readonly store: { readonly origin: string };
  readonly city: string;
  readonly state: string;
  readonly reachable: boolean;
  readonly methods: ReadonlyArray<{ readonly label: string; readonly amount: Money | null }>;
  readonly shipping: Money | null;
  readonly total: Money | null;
  readonly currency: string;
  readonly reason: string | null;
  readonly steps: readonly string[];
  readonly note: string;
}

export interface StockTransferView {
  readonly id: string;
  readonly chain: 'base' | 'solana';
  readonly asset: string;
  readonly symbol: string;
  readonly amount: string;
  readonly amount_units: string;
  readonly to: string;
  readonly network: 'sepolia' | 'mainnet';
  readonly outcome: 'sent' | 'failed';
  readonly tx_hash: string | null;
  readonly explorer: string | null;
  readonly reason: string | null;
  readonly at: string;
}

export interface StockTransfersView {
  readonly transfers: readonly StockTransferView[];
  readonly summary: string;
  readonly note: string;
}

export interface StockAttemptsView {
  readonly attempts: ReadonlyArray<{
    readonly id: string;
    readonly symbol: string;
    readonly amount: string;
    readonly outcome: 'bought' | 'refused' | 'failed' | 'skipped';
    readonly reason: string;
    readonly network: 'sepolia' | 'mainnet';
    readonly tx_hash: string | null;
    readonly at: string;
  }>;
  readonly summary: string;
}

/** Where a person signs in at the merchant themselves. */
export interface LoginHandoffView {
  readonly merchant: string;
  readonly login_url: string;
  readonly instructions: string;
  readonly link: Record<string, unknown>;
}

export interface LinkedSessionView {
  readonly merchant: string;
  readonly linked: boolean;
  readonly saved_at?: string;
  readonly expires_at?: string;
  readonly removed?: boolean;
}

export interface StreetAddress {
  readonly name: string;
  readonly phone: string;
  readonly street: string;
  readonly city: string;
  readonly state: string;
  readonly email?: string;
  readonly postal_code?: string;
  readonly country?: string;
}

export type Delivery =
  | { readonly type: 'coordinates'; readonly latitude: number; readonly longitude: number }
  | { readonly type: 'address'; readonly address: StreetAddress };

export class CommerceClient {
  readonly #options: ClientOptions;

  constructor(options: ClientOptions) {
    if (!/^https?:\/\//.test(options.baseUrl)) throw new Error('baseUrl must be http or https');
    if (typeof options.apiKey !== 'string' || options.apiKey.length < 20) throw new Error('apiKey is required');
    this.#options = options;
  }

  async #call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const send = this.#options.fetchImpl ?? fetch;
    const response = await send(`${this.#options.baseUrl.replace(/\/$/, '')}${path}`, {
      ...init,
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.#options.apiKey,
        'x-client': this.#options.client ?? 'sdk',
        ...(init.headers ?? {}),
      },
    });
    const text = await response.text();
    const parsed = text ? (JSON.parse(text) as unknown) : {};
    if (!response.ok) {
      const body = parsed as Partial<ApiErrorBody>;
      throw new ApiError({
        ...body,
        error: body.error ?? 'internal',
        message: body.message ?? `request failed with ${response.status}`,
        status: response.status,
      });
    }
    return parsed as T;
  }

  search(
    query: string,
    options: {
      category?: string;
      limit?: number;
      userRef?: string;
      city?: string;
      address?: string;
      country?: string;
      state?: string;
      area?: string;
      merchant?: string;
      origin?: string;
      destination?: string;
      departureDate?: string;
      adults?: number;
      checkIn?: string;
      checkOut?: string;
    } = {},
  ) {
    return this.#call<{
      items: SearchItem[];
      cached: boolean;
      merchant?: string;
      note?: string;
      location_required?: boolean;
      missing?: string[];
      ask?: string;
      next_step?: string;
      timed_out?: boolean;
      sources?: ReadonlyArray<{ merchant: string; count: number; failed?: boolean; timed_out?: boolean }>;
    }>('/v1/search', {
      method: 'POST',
      body: JSON.stringify({
        query,
        category: options.category,
        limit: options.limit,
        user_ref: options.userRef,
        city: options.city,
        address: options.address,
        country: options.country,
        state: options.state,
        area: options.area,
        merchant: options.merchant,
        origin: options.origin,
        destination: options.destination,
        departure_date: options.departureDate,
        adults: options.adults,
        check_in: options.checkIn,
        check_out: options.checkOut,
      }),
    });
  }

  item(id: string) {
    return this.#call<{
      id: string;
      merchant: string;
      title: string;
      price: Money;
      image: string;
      url: string;
      variants: Array<{ id: string; title: string; price: Money; available: boolean }>;
      add_ons: Array<{ id: string; title: string; price: Money }>;
    }>(`/v1/items/${encodeURIComponent(id)}`);
  }

  quote(
    itemId: string,
    delivery: Delivery,
    options: {
      quantity?: number;
      mode?: 'handoff' | 'browser';
      userRef?: string;
      paymentMethod?: string;
      /** A basket from one shop; the first line is the item the quote is filed under. */
      items?: Array<{ itemId: string; quantity: number }>;
      /** Who is flying, on a seat that is not delivered. */
      traveler?: { name: string; dateOfBirth: string; gender: 'm' | 'f'; email: string; phone: string };
      /** Name, email and phone the person typed for a guest checkout. */
      guest?: { name?: string; first_name?: string; last_name?: string; email: string; phone: string };
      /** The film, date, time and ticket count they picked. */
      showing?: {
        film: string;
        date: string;
        time: string;
        tickets: number;
        ticket_type?: string;
        ticket_lines?: Array<{ type: string; quantity: number }>;
        snack?: string;
        snacks?: Array<{ name: string; quantity: number }>;
      };
      /** A hotel note they asked for. "none" is an answer. */
      specialRequests?: string;
      /** Answers to the store's own checkout questions, by the field key the quote named. */
      answers?: Record<string, string>;
      /** The checkout run a pending quote named, to keep reading that same run. */
      runId?: string;
    } = {},
  ) {
    const { paymentMethod, userRef, items, traveler, guest, showing, specialRequests, runId, ...rest } = options;
    return this.#call<QuoteView>('/v1/quote', {
      method: 'POST',
      body: JSON.stringify({
        item_id: itemId,
        delivery,
        ...rest,
        ...(runId ? { run_id: runId } : {}),
        ...(items && items.length > 0 ? { items: items.map((line) => ({ item_id: line.itemId, quantity: line.quantity })) } : {}),
        ...(traveler
          ? {
              traveler: {
                name: traveler.name,
                date_of_birth: traveler.dateOfBirth,
                gender: traveler.gender,
                email: traveler.email,
                phone: traveler.phone,
              },
            }
          : {}),
        ...(guest ? { guest } : {}),
        ...(showing ? { showing } : {}),
        ...(paymentMethod ? { payment_method: paymentMethod } : {}),
        ...(specialRequests !== undefined ? { special_requests: specialRequests } : {}),
        user_ref: userRef,
      }),
    });
  }

  /**
   * The link-driven path: a store the person named, not one we integrated. Each
   * answer says what the API decided, and nothing here approves or pays anything.
   */
  resolveStore(store: string) {
    return this.#call<{
      tier: 'ucp' | 'adapter' | 'browser' | 'unsupported';
      host: string;
      origin?: string;
      protocol?: string;
      reason?: string;
    }>(`/v1/stores/resolve?store=${encodeURIComponent(store)}`);
  }

  /**
   * A store connection the person authorizes themselves. The answer carries the
   * link they open; nothing here sees a password or a one-time code.
   */
  startStoreConnection(provider: 'chowdeck', userRef: string) {
    return this.#call<{
      provider: string;
      connect_url: string;
      state: string;
      expires_at: string;
      next_step: string;
    }>(`/v1/connections/${provider}`, { method: 'POST', body: JSON.stringify({ user_ref: userRef }) });
  }

  storeConnection(provider: 'chowdeck', userRef: string) {
    return this.#call<{
      provider: string;
      connected: boolean;
      user_ref?: string | null;
      connection_key?: string;
      expires_at?: string;
      scope?: string | null;
    }>(`/v1/connections/${provider}?user_ref=${encodeURIComponent(userRef)}`);
  }

  /** Retire a stored connection, so a bad filing can be cleared without waiting it out. */
  disconnectStoreConnection(provider: 'chowdeck', userRef: string) {
    return this.#call<{ provider: string; disconnected: boolean }>(
      `/v1/connections/${provider}?user_ref=${encodeURIComponent(userRef)}`,
      { method: 'DELETE' },
    );
  }

  quoteStore(url: string, options: { city?: string } = {}) {
    const query = new URLSearchParams({ url, ...(options.city ? { city: options.city } : {}) });
    return this.#call<{
      store: { url: string; title: string; image: string };
      price: Money;
      availability: 'in_stock' | 'out_of_stock' | null;
      source: 'json-ld' | 'opengraph' | 'microdata' | 'visible';
    }>(`/v1/stores/quote?${query.toString()}`);
  }

  /** Buy from a store that speaks UCP, through the card vault. */
  buyAtStore(input: {
    store: string;
    delivery: StreetAddress;
    userRef: string;
    idempotencyKey: string;
    query?: string;
    items?: readonly { readonly id: string; readonly quantity: number }[];
    country?: string;
  }) {
    return this.#call<{
      store: { origin: string; name?: string };
      currency: string;
      idempotency_key: string;
      transaction: {
        id: string;
        step: string;
        next_action: string;
        approval_url?: string;
        order?: { outcome: string; label?: string };
        total?: { amount: string; currency: string };
      };
      next_step: string;
    }>('/v1/stores/buy', {
      method: 'POST',
      headers: { 'idempotency-key': input.idempotencyKey },
      body: JSON.stringify({
        store: input.store,
        address: input.delivery,
        user_ref: input.userRef,
        ...(input.country ? { country: input.country } : {}),
        ...(input.query ? { query: input.query } : {}),
        ...(input.items ? { items: input.items } : {}),
      }),
    });
  }

  /** Order from a store with no adapter: the order and its ceiling come first. */
  checkoutStore(input: {
    url: string;
    variantId: string;
    price: Money;
    delivery: StreetAddress;
    userRef: string;
    idempotencyKey: string;
    title?: string;
    quantity?: number;
    maxSpend?: Money;
  }) {
    return this.#call<OrderView & { checkout_url: string; next_step: string }>('/v1/stores/checkout', {
      method: 'POST',
      headers: { 'idempotency-key': input.idempotencyKey },
      body: JSON.stringify({
        url: input.url,
        variant_id: input.variantId,
        price: input.price,
        address: input.delivery,
        user_ref: input.userRef,
        ...(input.title ? { title: input.title } : {}),
        ...(input.quantity ? { quantity: input.quantity } : {}),
        ...(input.maxSpend ? { max_spend: input.maxSpend } : {}),
      }),
    });
  }

  /** Cancel an order that has not been paid. Refused once money has moved. */
  cancelOrder(orderId: string, userRef: string) {
    return this.#call<OrderView>(`/v1/orders/${encodeURIComponent(orderId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ user_ref: userRef }),
    });
  }

  /** Ask the store's own checkout whether it delivers to an address, and what it charges. */
  storeShipping(input: { url: string; delivery: StreetAddress; variantId?: string; quantity?: number }) {
    return this.#call<DeliveryReadView>('/v1/stores/shipping', {
      method: 'POST',
      body: JSON.stringify({
        url: input.url,
        address: input.delivery,
        ...(input.variantId ? { variant_id: input.variantId } : {}),
        ...(input.quantity ? { quantity: input.quantity } : {}),
      }),
    });
  }

  /** After the person approves: place the order and read the account to pay by hand. */
  placeTransfer(orderId: string, delivery: StreetAddress, userRef: string) {
    return this.#call<{
      order_id: string;
      status: string;
      merchant_order_ref: string | null;
      status_url?: string | null;
      /** The cinema's own review basket link, when the person pays on its page. */
      payment_url?: string;
      confirmed: boolean;
      already?: boolean;
      instruction?: {
        kind: 'transfer';
        method: string;
        bank: string;
        accountName: string;
        accountNumber: string;
        amount: { units: number; currency: string };
        reference?: string;
      };
      next_step: string;
    }>(`/v1/orders/${encodeURIComponent(orderId)}/place-transfer`, {
      method: 'POST',
      body: JSON.stringify({ address: delivery, user_ref: userRef }),
    });
  }

  /**
   * After the person approves: pay the store's own checkout with the card they stored.
   * A store that takes the vault card through its own checkout needs no address
   * here: its cart was built from the quote, so delivery may be left out.
   */
  payVault(orderId: string, delivery: StreetAddress | undefined, userRef: string) {
    return this.#call<VaultPaymentView>(`/v1/orders/${encodeURIComponent(orderId)}/pay-vault`, {
      method: 'POST',
      body: JSON.stringify({ ...(delivery === undefined ? {} : { address: delivery }), user_ref: userRef }),
    });
  }

  /**
   * Pay a store's own checkout with the card the person stored, through the
   * merchant's own card step. The answer is the vault's approval link when the
   * person still has to approve, and the store's own page is the witness after.
   */
  payCard(orderId: string, userRef: string) {
    return this.#call<{
      readonly order_id: string;
      readonly status: 'paying' | 'paid' | 'pending' | 'failed';
      readonly card_transaction?: string;
      readonly approval_url?: string;
      /** A cinema's own payment page to hand the person (Genesis): they pay there by card. */
      readonly payment_url?: string;
      /** When the vault has no card for the person yet: where they add one. */
      readonly add_card_url?: string;
      readonly filled?: readonly string[];
      /** The store's own delivery PIN, when it states one after taking the money. */
      readonly order_pin?: string;
      /** The store's own order number, when the payment created one. */
      readonly merchant_order_ref?: string;
      readonly next_step?: string;
      readonly reason?: string;
    }>(`/v1/orders/${encodeURIComponent(orderId)}/pay-card`, {
      method: 'POST',
      body: JSON.stringify({ user_ref: userRef }),
    });
  }

  /** Where a vault payment stands, without opening the store again. */
  vaultPayment(orderId: string) {
    return this.#call<VaultPaymentView>(`/v1/orders/${encodeURIComponent(orderId)}/pay-vault`);
  }

  /**
   * Place an approved order the store pays from the person's own account.
   *
   * The store's flow is prepare-then-confirm, and confirming is what creates and
   * pays the order; the person has already approved the ceiling, and the store's
   * app asks them for their PIN to release the money.
   */
  placeOrder(orderId: string, userRef: string) {
    return this.#call<{
      order_id: string;
      status: string;
      merchant_order_ref: string | null;
      /** The store's own cart page, when the cart is filled for the person to pay. */
      cart_url?: string | null;
      already?: boolean;
      next_step: string;
    }>(`/v1/orders/${encodeURIComponent(orderId)}/place`, {
      method: 'POST',
      body: JSON.stringify({ user_ref: userRef }),
    });
  }

  /** Where a card payment on the store's own checkout stands, without starting one. */
  cardPayment(orderId: string) {
    return this.#call<{
      order_id: string;
      status: 'paying' | 'paid' | 'pending' | 'failed';
      card_transaction?: string;
      approval_url?: string;
      /** A cinema's own payment page to hand the person (Genesis): they pay there by card. */
      payment_url?: string;
      /** When the vault has no card for the person yet: where they add one. */
      add_card_url?: string;
      filled?: readonly string[];
      order_pin?: string;
      merchant_order_ref?: string;
      next_step?: string;
      reason?: string;
    }>(`/v1/orders/${encodeURIComponent(orderId)}/pay-card`);
  }

  /** Ask the store's own page what happened, now, rather than at the next tick. */
  observeOrder(orderId: string, paymentUrl?: string) {
    return this.#call<{
      order_id: string;
      status: string;
      merchant_order_ref: string | null;
      status_url: string | null;
      observed: {
        paid: boolean;
        placed: boolean;
        shipped: boolean;
        delivered: boolean;
        unsuccessful: boolean;
        tracking: string | null;
        carrier: string | null;
        evidence: string;
      };
      advanced: string[];
    }>(`/v1/orders/${encodeURIComponent(orderId)}/observe`, {
      method: 'POST',
      body: JSON.stringify(paymentUrl ? { payment_url: paymentUrl } : {}),
    });
  }

  createOrder(input: {
    quoteId: string;
    /** Omit to follow the mode the saved quote was priced in. */
    mode?: 'handoff' | 'browser';
    idempotencyKey: string;
    maxSpend: Money;
    userRef: string;
    /** A repeat grant the person already approved, when this is a repeat buy. */
    repeatGrantId?: string;
  }) {
    return this.#call<OrderView>('/v1/orders', {
      method: 'POST',
      body: JSON.stringify({
        quote_id: input.quoteId,
        ...(input.mode === undefined ? {} : { mode: input.mode }),
        idempotency_key: input.idempotencyKey,
        max_spend: input.maxSpend,
        user_ref: input.userRef,
        ...(input.repeatGrantId ? { repeat_grant_id: input.repeatGrantId } : {}),
      }),
    });
  }

  /**
   * Ask the person to grant permission for repeat buys of one item.
   *
   * The answer carries an approval link; the grant is pending until the person
   * approves its terms with their passkey. Nothing here can approve it.
   */
  requestRepeatGrant(input: {
    userRef: string;
    merchant: string;
    itemId: string;
    title?: string;
    quantity?: number;
    maxPerOrder: Money;
    maxRuns?: number;
    expiresInDays?: number;
  }) {
    return this.#call<RepeatGrantView & { terms: unknown; terms_hash: string; link_expires_at: string; approval_url: string; next_step: string }>('/v1/repeat-grants', {
      method: 'POST',
      body: JSON.stringify({
        user_ref: input.userRef,
        merchant: input.merchant,
        item_id: input.itemId,
        ...(input.title ? { title: input.title } : {}),
        ...(input.quantity === undefined ? {} : { quantity: input.quantity }),
        max_per_order: input.maxPerOrder,
        ...(input.maxRuns === undefined ? {} : { max_runs: input.maxRuns }),
        ...(input.expiresInDays === undefined ? {} : { expires_in_days: input.expiresInDays }),
      }),
    });
  }

  /** Every repeat grant this person has asked for or been given, newest first. */
  repeatGrants(userRef: string) {
    return this.#call<{ grants: RepeatGrantView[]; note: string }>(`/v1/repeat-grants?user_ref=${encodeURIComponent(userRef)}`);
  }

  /** End a grant now; the agent has to ask the person again. */
  revokeRepeatGrant(grantId: string, userRef: string) {
    return this.#call<RepeatGrantView & { revoked: boolean; next_step: string }>(`/v1/repeat-grants/${encodeURIComponent(grantId)}/revoke`, {
      method: 'POST',
      body: JSON.stringify({ user_ref: userRef }),
    });
  }

  order(id: string) {
    return this.#call<OrderView>(`/v1/orders/${encodeURIComponent(id)}`);
  }

  cancel(id: string) {
    return this.#call<OrderView>(`/v1/orders/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' });
  }

  /**
   * The login handoff. Returns the merchant's own sign-in page: the person logs in
   * there, and `linkSession` keeps the browser state they produce.
   */
  login(merchant: string, options: { userRef?: string } = {}) {
    const query = options.userRef ? `?user_ref=${encodeURIComponent(options.userRef)}` : '';
    return this.#call<LoginHandoffView>(`/v1/sessions/${encodeURIComponent(merchant)}${query}`);
  }

  /**
   * A store sign-in link: the person types their store email or phone and
   * password on our page, and the browser signs in and keeps the session.
   */
  storeSignin(merchant: 'konga' | 'jumia', input: { userRef: string; city?: string; device?: 'desktop' | 'mobile' }) {
    return this.#call<{
      merchant: 'konga' | 'jumia';
      signin_url: string;
      expires_at: string;
      instruction: string;
    }>(`/v1/sessions/${merchant}/signin`, {
      method: 'POST',
      body: JSON.stringify({
        user_ref: input.userRef,
        ...(input.city ? { city: input.city } : {}),
        ...(input.device ? { device: input.device } : {}),
      }),
    });
  }

  /** A Konga sign-in link. Kept for callers that named the store. */
  kongaSignin(input: { userRef: string; city?: string; device?: 'desktop' | 'mobile' }) {
    return this.storeSignin('konga', input);
  }

  linkSession(merchant: string, storageState: unknown, options: { userRef?: string; ttlSeconds?: number } = {}) {
    return this.#call<LinkedSessionView>(`/v1/sessions/${encodeURIComponent(merchant)}`, {
      method: 'POST',
      body: JSON.stringify({
        storage_state: storageState,
        ...(options.userRef ? { user_ref: options.userRef } : {}),
        ...(options.ttlSeconds ? { ttl_seconds: options.ttlSeconds } : {}),
      }),
    });
  }

  /** Empty the cart a store holds for this person, so a stale basket is not priced. */
  clearCart(merchant: string, input: { vendorId?: number; userRef?: string } = {}) {
    return this.#call<{ merchant: string; cleared: number }>(`/v1/carts/${encodeURIComponent(merchant)}/clear`, {
      method: 'POST',
      body: JSON.stringify({
        ...(input.vendorId === undefined ? {} : { vendor_id: input.vendorId }),
        ...(input.userRef ? { user_ref: input.userRef } : {}),
      }),
    });
  }

  unlinkSession(merchant: string, options: { userRef?: string } = {}) {
    const query = options.userRef ? `?user_ref=${encodeURIComponent(options.userRef)}` : '';
    return this.#call<LinkedSessionView>(`/v1/sessions/${encodeURIComponent(merchant)}${query}`, {
      method: 'DELETE',
      body: '{}',
    });
  }

  /** Operator queries: active developers, consumers, the funnel and per-merchant success. */
  summary() {
    return this.#call<Record<string, unknown>>('/v1/usage/summary');
  }

  events() {
    return this.#call<{ events: Array<Record<string, unknown>> }>('/v1/usage/events');
  }

  /** The tokenized stocks this deployment can buy, on either rail, and the limits it enforces. */
  stocks(chain?: 'base' | 'solana' | 'all') {
    const query = chain ? `?chain=${encodeURIComponent(chain)}` : '';
    return this.#call<StockCatalogueView>(`/v1/stocks${query}`);
  }

  /** This person's own wallet on each rail, created for them and reused. */
  stockWallets(userRef?: string) {
    return this.#call<{
      network: 'sepolia' | 'mainnet';
      base: { configured: boolean; address: string | null; reason: string | null; asset: string };
      solana: { configured: boolean; address: string | null; reason: string | null; asset: string };
      note: string;
    }>(userRef ? `/v1/stocks/wallets?user_ref=${encodeURIComponent(userRef)}` : '/v1/stocks/wallets');
  }

  /** The link a person opens to create their passkey, and whether they have one. */
  passkeyLink(userRef: string) {
    return this.#call<{
      url: string;
      passkey_url: string;
      expires_at: string;
      enrolled: boolean;
      enrolled_at: number | null;
      /** The domains that already have a passkey for this person. */
      domains: string[];
      note: string;
    }>(`/v1/passkeys/link?user_ref=${encodeURIComponent(userRef)}`);
  }

  /**
   * A link where the person stores their own card, once, with their passkey.
   * The card never reaches this process: only their Agentcard user id does.
   */
  vaultLink(userRef?: string) {
    return this.#call<{
      id: string;
      url: string;
      poll_interval?: number;
      expires_at: string;
      test_mode: boolean;
      instruction: string;
    }>('/v1/vault/session', {
      method: 'POST',
      body: JSON.stringify(userRef === undefined ? {} : { user_ref: userRef }),
    });
  }

  /**
   * Where this person's identity check stands. A flight, and any checkout that
   * pays with a card issued in their name, cannot go through until it is approved.
   * The page, when there is one, is the provider's; documents never come back here.
   */
  identity(userRef: string) {
    return this.#call<{
      status: string;
      verification_url: string | null;
      why: string;
      next_step: string;
      reason?: string;
    }>(`/v1/identity?user_ref=${encodeURIComponent(userRef)}`);
  }

  /** Whether a card is already stored for this person, which vault user it is, and their vault page. */
  vaultCard(userRef: string) {
    return this.#call<{
      linked: boolean;
      /** Whether the person has the passkey that approves every charge. */
      passkey_enrolled: boolean;
      /** A card is ready to pay only when both a card and a passkey are in place. */
      ready: boolean;
      user_id: string | null;
      test_mode?: boolean;
      linked_at?: string;
      /** The card vault's own page, or null when the vault did not open one. */
      page_url: string | null;
      page_expires_at: string | null;
      page_error?: string;
      limits_url: string;
      limits_expires_at: string;
    }>(`/v1/vault/card?user_ref=${encodeURIComponent(userRef)}`);
  }

  /** The limits this person set, and the page where they change them. */
  stockLimits(userRef: string) {
    return this.#call<{
      limits: PersonLimitsView;
      fields: LimitFieldView[];
      url: string;
      expires_at: string;
      note: string;
    }>(`/v1/stocks/limits?user_ref=${encodeURIComponent(userRef)}`);
  }

  /** What this person's two wallets hold right now, read from each chain. */
  stockBalance(userRef: string) {
    return this.#call<{
      network: 'sepolia' | 'mainnet';
      read_on: 'mainnet';
      base: BalanceRead;
      solana: BalanceRead;
      note: string;
    }>(`/v1/stocks/balance?user_ref=${encodeURIComponent(userRef)}`);
  }

  /** One transfer out of the person's own wallet. Mock on Sepolia, signed on mainnet. */
  sendStock(input: {
    userRef: string;
    chain: 'base' | 'solana';
    asset: 'usdc' | 'native';
    to: string;
    amount: string;
    confirm?: boolean;
  }) {
    return this.#call<StockSendView>('/v1/stocks/send', {
      method: 'POST',
      body: JSON.stringify({
        user_ref: input.userRef,
        chain: input.chain,
        asset: input.asset,
        to: input.to,
        amount: input.amount,
        confirm: input.confirm === true,
      }),
    });
  }

  /** One buy. On mainnet the API requires the person's signed approval for it. */
  buyStock(input: { symbol: string; amount: string; userRef: string; chain?: 'base' | 'solana' }) {
    return this.#call<StockBuyView>('/v1/stocks/buy', {
      method: 'POST',
      body: JSON.stringify({
        symbol: input.symbol,
        amount: input.amount,
        user_ref: input.userRef,
        ...(input.chain === undefined ? {} : { chain: input.chain }),
      }),
    });
  }

  createStockPlan(input: {
    symbol: string;
    amount: string;
    frequency: 'daily' | 'weekly';
    userRef: string;
    rule?: unknown;
    chain?: 'base' | 'solana';
  }) {
    return this.#call<{ plan: StockPlanView; summary: string; next_step: string }>('/v1/stocks/plans', {
      method: 'POST',
      body: JSON.stringify({
        symbol: input.symbol,
        amount: input.amount,
        frequency: input.frequency,
        user_ref: input.userRef,
        ...(input.rule === undefined ? {} : { rule: input.rule }),
        ...(input.chain === undefined ? {} : { chain: input.chain }),
      }),
    });
  }

  stockPlans(userRef: string) {
    return this.#call<StockPlansView>(`/v1/stocks/plans?user_ref=${encodeURIComponent(userRef)}`);
  }

  cancelStockPlan(id: string, userRef: string) {
    return this.#call<{ plan: StockPlanView; cancelled: boolean }>(
      `/v1/stocks/plans/${encodeURIComponent(id)}/cancel`,
      { method: 'POST', body: JSON.stringify({ user_ref: userRef }) },
    );
  }

  stockAttempts(userRef: string) {
    return this.#call<StockAttemptsView>(`/v1/stocks/attempts?user_ref=${encodeURIComponent(userRef)}`);
  }

  /** Every transfer out of this person's wallet, on either chain. */
  stockTransfers(userRef: string, options: { chain?: 'base' | 'solana'; limit?: number } = {}) {
    const query = new URLSearchParams({ user_ref: userRef });
    if (options.chain) query.set('chain', options.chain);
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    return this.#call<StockTransfersView>(`/v1/stocks/transfers?${query.toString()}`);
  }

  /** What is held, priced against the last price seen, with the week's cap left. */
  stockPortfolio(userRef: string) {
    return this.#call<StockPortfolioView>(`/v1/stocks/positions?user_ref=${encodeURIComponent(userRef)}`);
  }
}
