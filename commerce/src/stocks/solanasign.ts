/**
 * The Solana signing boundary, the same shape as the Base one: this package
 * builds a transaction and a separate, fixed script holds the key, signs and
 * sends it.
 *
 * The split is what keeps a key out of reach of every HTTP route, MCP tool and
 * model turn. The script also refuses anything but the swap it was asked for, so
 * a transaction that arrived from somewhere else cannot be signed by accident.
 */
import { CommerceError } from '../core/errors.ts';
import { findSignerScript, runSignerScript } from './signer.ts';
import type { SolanaSigner } from './solanabuy.ts';
import type { StockWallet } from './walletstore.ts';

const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{40,100}$/;
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const BASE64 = /^[A-Za-z0-9+/=]{100,20000}$/;
const WALLET_ID = /^[A-Za-z0-9]{8,64}$/;
const WALLET_KEY = /^[A-Za-z0-9_-]{8,64}$/;

export interface SolanaSignerOptions {
  /** Absolute path to the signer script. */
  readonly script: string;
  readonly timeoutMs?: number;
}

export class PrivySolanaSigner implements SolanaSigner {
  readonly #options: SolanaSignerOptions;

  constructor(options: SolanaSignerOptions) {
    this.#options = options;
  }

  async address(): Promise<string> {
    const out = await runSignerScript(this.#options.script, JSON.stringify({ kind: 'address' }), this.#options.timeoutMs ?? 30_000);
    const parsed = JSON.parse(out) as { address?: string };
    if (typeof parsed.address !== 'string' || !MINT.test(parsed.address)) {
      throw new CommerceError('rail_unavailable', 'the signer did not return a Solana wallet address');
    }
    return parsed.address;
  }

  /** A wallet for one person, created by the script and reused by its key. */
  async walletFor(idempotencyKey: string): Promise<StockWallet> {
    if (!WALLET_KEY.test(idempotencyKey)) {
      throw new CommerceError('invalid_input', 'a wallet key is 8 to 64 letters, digits, dashes or underscores');
    }
    const out = await runSignerScript(
      this.#options.script,
      JSON.stringify({ kind: 'create', idempotency_key: idempotencyKey }),
      this.#options.timeoutMs ?? 45_000,
    );
    const parsed = JSON.parse(out) as { wallet_id?: string; address?: string };
    if (typeof parsed.wallet_id !== 'string' || !WALLET_ID.test(parsed.wallet_id) || typeof parsed.address !== 'string'
        || !MINT.test(parsed.address)) {
      throw new CommerceError('rail_unavailable', 'the signer did not return a Solana wallet');
    }
    return { walletId: parsed.wallet_id, address: parsed.address };
  }

  async sendTransfer(
    transaction: string,
    expected: { to: string; lamports: bigint },
    walletId: string,
    options: { cluster?: 'mainnet' | 'devnet' } = {},
  ): Promise<{ signature: string }> {
    if (!BASE64.test(transaction)) {
      throw new CommerceError('invalid_input', 'a base64 transaction is required');
    }
    if (!MINT.test(expected.to)) {
      throw new CommerceError('invalid_input', 'a Solana recipient is required');
    }
    if (expected.lamports <= 0n) {
      throw new CommerceError('invalid_input', 'a transfer needs a positive amount');
    }
    if (!WALLET_ID.test(walletId)) {
      throw new CommerceError('invalid_input', 'a wallet id is required to sign a transfer');
    }
    const out = await runSignerScript(
      this.#options.script,
      JSON.stringify({
        kind: 'transfer',
        wallet_id: walletId,
        transaction,
        to: expected.to,
        lamports: expected.lamports.toString(),
        cluster: options.cluster ?? 'mainnet',
      }),
      this.#options.timeoutMs ?? 90_000,
    );
    const parsed = JSON.parse(out) as { signature?: string };
    if (typeof parsed.signature !== 'string' || !SIGNATURE.test(parsed.signature)) {
      throw new CommerceError('payment_failed', 'the signer returned an unexpected signature');
    }
    return { signature: parsed.signature };
  }

  /** One USDC transfer, checked by the script against the accounts named here. */
  async sendUsdc(
    transaction: string,
    expected: { to: string; mint: string; sourceAta: string; destinationAta: string; amountUnits: bigint },
    walletId: string,
    options: { cluster?: 'mainnet' | 'devnet' } = {},
  ): Promise<{ signature: string }> {
    if (!BASE64.test(transaction)) {
      throw new CommerceError('invalid_input', 'a base64 transaction is required');
    }
    for (const address of [expected.to, expected.mint, expected.sourceAta, expected.destinationAta]) {
      if (!MINT.test(address)) throw new CommerceError('invalid_input', 'a USDC transfer names four Solana addresses');
    }
    if (expected.amountUnits <= 0n) throw new CommerceError('invalid_input', 'a transfer needs a positive amount');
    if (!WALLET_ID.test(walletId)) {
      throw new CommerceError('invalid_input', 'a wallet id is required to sign a transfer');
    }
    const out = await runSignerScript(
      this.#options.script,
      JSON.stringify({
        kind: 'spl_transfer',
        wallet_id: walletId,
        transaction,
        to: expected.to,
        mint: expected.mint,
        source_ata: expected.sourceAta,
        destination_ata: expected.destinationAta,
        amount_units: expected.amountUnits.toString(),
        decimals: 6,
        cluster: options.cluster ?? 'mainnet',
      }),
      this.#options.timeoutMs ?? 90_000,
    );
    const parsed = JSON.parse(out) as { signature?: string };
    if (typeof parsed.signature !== 'string' || !SIGNATURE.test(parsed.signature)) {
      throw new CommerceError('payment_failed', 'the signer returned an unexpected signature');
    }
    return { signature: parsed.signature };
  }

  async sendTransaction(
    transaction: string,
    expected: { inputMint: string; outputMint: string },
    walletId: string,
  ): Promise<{ signature: string }> {
    if (!BASE64.test(transaction)) {
      throw new CommerceError('invalid_input', 'a base64 transaction is required');
    }
    if (!WALLET_ID.test(walletId)) {
      throw new CommerceError('invalid_input', 'a wallet id is required to sign a buy');
    }
    const out = await runSignerScript(
      this.#options.script,
      JSON.stringify({
        kind: 'send',
        wallet_id: walletId,
        transaction,
        input_mint: expected.inputMint,
        output_mint: expected.outputMint,
      }),
      this.#options.timeoutMs ?? 90_000,
    );
    const parsed = JSON.parse(out) as { signature?: string };
    if (typeof parsed.signature !== 'string' || !SIGNATURE.test(parsed.signature)) {
      throw new CommerceError('payment_failed', 'the signer returned an unexpected signature');
    }
    return { signature: parsed.signature };
  }
}

/**
 * A signer only when the operator pointed us at one. Without it the mock network
 * still works and a live Solana buy refuses in plain words instead of failing
 * halfway through a swap.
 */
export function solanaSignerFromEnv(env: NodeJS.ProcessEnv = process.env): SolanaSigner | null {
  const configured = String(env.SOLANA_SIGNER_SCRIPT ?? '').trim();
  const script = configured || findSignerScript('send-solana-swap.mjs');
  if (!configured && !env.PRIVY_SOLANA_WALLET_ID) return null;
  return new PrivySolanaSigner({ script });
}
