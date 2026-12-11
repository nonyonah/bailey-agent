/**
 * The Solana signing boundary, the same shape as the Base one: this package
 * builds a transaction and a separate, fixed script holds the key, signs and
 * sends it.
 *
 * The split is what keeps a key out of reach of every HTTP route, MCP tool and
 * model turn. The script also refuses anything but the swap it was asked for, so
 * a transaction that arrived from somewhere else cannot be signed by accident.
 */
import path from 'node:path';
import { CommerceError } from '../core/errors.ts';
import { runSignerScript } from './signer.ts';
import type { SolanaSigner } from './solanabuy.ts';

const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{40,100}$/;
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const BASE64 = /^[A-Za-z0-9+/=]{100,20000}$/;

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

  async sendTransaction(transaction: string, expected: { inputMint: string; outputMint: string }): Promise<{ signature: string }> {
    if (!BASE64.test(transaction)) {
      throw new CommerceError('invalid_input', 'a base64 transaction is required');
    }
    const out = await runSignerScript(
      this.#options.script,
      JSON.stringify({ kind: 'send', transaction, input_mint: expected.inputMint, output_mint: expected.outputMint }),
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
  const fallback = path.resolve(import.meta.dirname, '../../../integrations/privy/send-solana-swap.mjs');
  const script = configured || fallback;
  if (!configured && !env.PRIVY_SOLANA_WALLET_ID) return null;
  return new PrivySolanaSigner({ script });
}
