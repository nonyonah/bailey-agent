/**
 * Privy's Solana wallet, agent-assigned, as we already do for the Base wallet.
 *
 * The wallet belongs to the Privy app; this box holds an authorization key that
 * Privy accepts for signing and can be revoked in the dashboard. Every swap is
 * still gated by our own approval link before this is called, so the key alone
 * cannot spend: it needs a prepared, capped, in-memory transaction first.
 */
import { createSign } from 'node:crypto';

const PRIVY = 'https://api.privy.io/v1';
export const SOLANA_MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
export const SOLANA_DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';

type WalletRow = { id?: string; address?: string; chain_type?: string };

/**
 * Privy hands the authorization key as base64 PKCS#8, sometimes as a PEM. Node
 * needs one shape, so normalise both rather than asking an operator to edit it.
 */
export function normalizeKey(raw: string): string {
  const text = String(raw ?? '').replaceAll('\\n', '\n').trim();
  if (text.includes('BEGIN PRIVATE KEY') || text.includes('BEGIN EC PRIVATE KEY')) return text;
  const compact = text.replace(/\s+/g, '');
  const der = Buffer.from(compact, 'base64');
  if (der.length && der[0] === 0x30) {
    const lines = der.toString('base64').match(/.{1,64}/g) ?? [];
    return `-----BEGIN PRIVATE KEY-----\n${lines.join('\n')}\n-----END PRIVATE KEY-----\n`;
  }
  return text;
}

function base64url(value: Buffer | string): string {
  return Buffer.from(value).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/** The JWT Privy wants in `privy-authorization-signature`, signed with our P-256 key. */
export function authorizationSignature(privateKeyPem: string, appId: string, url: string, body: string, at = Math.floor(Date.now() / 1000)) {
  const header = base64url(JSON.stringify({ alg: 'ES256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({
    iat: at,
    exp: at + 60,
    iss: 'privy.io',
    aud: appId,
    uri: url,
    body_hash: base64url(Buffer.from(body).toString('base64')),
  }));
  const signer = createSign('SHA256');
  signer.update(`${header}.${payload}`);
  const signature = signer.sign(normalizeKey(privateKeyPem));
  return `${header}.${payload}.${base64url(signature)}`;
}

export class PrivySolanaWallet {
  readonly #appId: string;
  readonly #appSecret: string;
  readonly #authorizationKey: string;
  readonly #walletId: string;
  readonly #fetch: typeof fetch;
  readonly #caip2: string;

  constructor(input: { appId: string; appSecret: string; authorizationKey: string; walletId: string;
                       fetchImpl?: typeof fetch; caip2?: string }) {
    if (!input.appId || !input.appSecret) throw new Error('Privy app id and secret are required');
    if (!input.authorizationKey) throw new Error('a Privy authorization key is required to sign');
    if (!input.walletId) throw new Error('a Privy Solana wallet id is required');
    this.#appId = input.appId;
    this.#appSecret = input.appSecret;
    this.#authorizationKey = normalizeKey(input.authorizationKey);
    this.#walletId = input.walletId;
    this.#fetch = input.fetchImpl ?? fetch;
    this.#caip2 = input.caip2 ?? SOLANA_MAINNET;
  }

  get walletId() {
    return this.#walletId;
  }

  async #call(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const url = `${PRIVY}${path}`;
    const payload = JSON.stringify(body);
    const auth = 'Basic ' + Buffer.from(`${this.#appId}:${this.#appSecret}`).toString('base64');
    const response = await this.#fetch(url, {
      method: 'POST',
      headers: {
        authorization: auth,
        'privy-app-id': this.#appId,
        'privy-authorization-signature': authorizationSignature(this.#authorizationKey, this.#appId, url, payload),
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': 'Bailey-commerce/0.1',
      },
      body: payload,
    });
    const text = await response.text();
    const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (!response.ok) {
      const raw = typeof parsed.error === 'string' ? parsed.error : (parsed.error as { message?: string } | undefined)?.message;
      const detail = String(raw ?? `Privy returned HTTP ${response.status}`)
        .replace(/^Error broadcasting transaction with message:\s*/, '');
      if (/InvalidAccountForFee|insufficient (funds|lamports)/i.test(detail)) {
        throw new Error('the agent wallet has no SOL for the network fee; fund it and quote again');
      }
      throw new Error(detail);
    }
    return parsed;
  }

  /** Reads the wallet so the swap can be built for the address that will pay. */
  async address(): Promise<string> {
    const auth = 'Basic ' + Buffer.from(`${this.#appId}:${this.#appSecret}`).toString('base64');
    const response = await this.#fetch(`${PRIVY}/wallets/${this.#walletId}`, {
      headers: { authorization: auth, 'privy-app-id': this.#appId, accept: 'application/json', 'user-agent': 'Bailey-commerce/0.1' },
    });
    if (!response.ok) throw new Error(`Privy refused the wallet read (HTTP ${response.status})`);
    const data = (await response.json()) as WalletRow;
    if (!data.address) throw new Error('Privy returned no wallet address');
    return data.address;
  }

  /** Signs the prepared base64 transaction and broadcasts it. Returns the signature. */
  async signAndSend(transactionBase64: string, caip2 = this.#caip2): Promise<{ signature: string; transactionId: string | null }> {
    const data = (await this.#call(`/wallets/${this.#walletId}/rpc`, {
      method: 'signAndSendTransaction',
      caip2,
      params: { transaction: transactionBase64, encoding: 'base64' },
    })) as { data?: { hash?: string; transaction_id?: string } };
    const signature = data.data?.hash;
    if (!signature) throw new Error('Privy did not return a transaction signature');
    return { signature, transactionId: data.data?.transaction_id ?? null };
  }
}

/** A Solana wallet owned by the app, so the agent can act without a person's device. */
export class PrivyWalletAdmin {
  readonly #appId: string;
  readonly #appSecret: string;
  readonly #authorizationKey: string;
  readonly #fetch: typeof fetch;

  constructor(input: { appId: string; appSecret: string; authorizationKey: string; fetchImpl?: typeof fetch }) {
    this.#appId = input.appId;
    this.#appSecret = input.appSecret;
    this.#authorizationKey = normalizeKey(input.authorizationKey);
    this.#fetch = input.fetchImpl ?? fetch;
  }

  async listSolanaWallets(): Promise<WalletRow[]> {
    const auth = 'Basic ' + Buffer.from(`${this.#appId}:${this.#appSecret}`).toString('base64');
    const response = await this.#fetch(`${PRIVY}/wallets?chain_type=solana`, {
      headers: { authorization: auth, 'privy-app-id': this.#appId, accept: 'application/json', 'user-agent': 'Bailey-commerce/0.1' },
    });
    if (!response.ok) throw new Error(`Privy refused the wallet list (HTTP ${response.status})`);
    const data = (await response.json()) as { data?: WalletRow[] };
    return data.data ?? [];
  }

  async createSolanaWallet(): Promise<{ walletId: string; address: string }> {
    const url = `${PRIVY}/wallets`;
    const body = JSON.stringify({ chain_type: 'solana' });
    const auth = 'Basic ' + Buffer.from(`${this.#appId}:${this.#appSecret}`).toString('base64');
    const response = await this.#fetch(url, {
      method: 'POST',
      headers: {
        authorization: auth,
        'privy-app-id': this.#appId,
        'privy-authorization-signature': authorizationSignature(this.#authorizationKey, this.#appId, url, body),
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': 'Bailey-commerce/0.1',
      },
      body,
    });
    const text = await response.text();
    const parsed = text ? (JSON.parse(text) as WalletRow) : {};
    if (!response.ok) {
      const error = (parsed as { error?: { message?: string } }).error;
      throw new Error(error?.message ?? `Privy refused the wallet creation (HTTP ${response.status})`);
    }
    if (!parsed.id || !parsed.address) throw new Error('Privy returned no wallet id or address');
    return { walletId: parsed.id, address: parsed.address };
  }
}

export function privySolanaFromEnv(env: NodeJS.ProcessEnv = process.env): PrivySolanaWallet | null {
  const appId = env.PRIVY_APP_ID;
  const appSecret = env.PRIVY_APP_SECRET;
  const key = env.PRIVY_AUTHORIZATION_PRIVATE_KEY;
  const walletId = env.PRIVY_SOLANA_WALLET_ID;
  if (!appId || !appSecret || !key || !walletId) return null;
  try {
    return new PrivySolanaWallet({ appId, appSecret, authorizationKey: key, walletId,
                                   caip2: env.PRIVY_SOLANA_CAIP2 ?? SOLANA_MAINNET });
  } catch {
    return null;
  }
}
