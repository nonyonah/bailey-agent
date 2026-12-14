/**
 * The signing boundary. This package builds calldata; a separate, fixed script
 * holds the Privy key and sends the transaction, exactly as the Base Sepolia
 * worker already does for its self-transfers.
 *
 * The split is deliberate: no HTTP route, MCP tool or model turn can reach the
 * key, and the script refuses anything its own validation does not recognise.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { CommerceError } from '../core/errors.ts';
import type { StockSigner } from './buy.ts';
import type { StockWallet } from './walletstore.ts';

export interface PrivySignerOptions {
  /** Absolute path to the signer script. */
  readonly script: string;
  /** Extra environment for the script; it inherits ours otherwise. */
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

/** One fixed script, one JSON line in, one JSON line out. */
export function runSignerScript(script: string, payload: string, timeoutMs: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new CommerceError('payment_failed', 'the signer did not answer in time; the transaction state is unknown'));
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      err += chunk.toString();
    });
    child.on('error', () => {
      clearTimeout(timer);
      reject(new CommerceError('rail_unavailable', 'the signing script could not be started'));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        // The script prints one plain line; never surface its stdout, which could carry a hash without a receipt.
        reject(new CommerceError('payment_failed', err.trim() || 'the signer refused the transaction'));
        return;
      }
      resolve(out);
    });
    child.stdin.end(payload);
  });
}

const WALLET_ID = /^[A-Za-z0-9]{8,64}$/;
const WALLET_KEY = /^[A-Za-z0-9_-]{8,64}$/;

export class PrivyStockSigner implements StockSigner {
  readonly #options: PrivySignerOptions;

  constructor(options: PrivySignerOptions) {
    this.#options = options;
  }

  async address(): Promise<string> {
    const out = await runSignerScript(this.#options.script, JSON.stringify({ kind: 'address' }), this.#options.timeoutMs ?? 30_000);
    const parsed = JSON.parse(out) as { address?: string };
    if (typeof parsed.address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(parsed.address)) {
      throw new CommerceError('rail_unavailable', 'the signer did not return a wallet address');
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
        || !/^0x[0-9a-fA-F]{40}$/.test(parsed.address)) {
      throw new CommerceError('rail_unavailable', 'the signer did not return a wallet');
    }
    return { walletId: parsed.wallet_id, address: parsed.address };
  }

  async send(call: { to: string; data: string; value: string; chainId: number }, walletId: string): Promise<{ hash: string }> {
    if (!WALLET_ID.test(walletId)) {
      throw new CommerceError('invalid_input', 'a wallet id is required to sign a buy');
    }
    const out = await runSignerScript(
      this.#options.script,
      JSON.stringify({ kind: 'send', wallet_id: walletId, to: call.to, data: call.data, value: call.value, chain_id: call.chainId }),
      this.#options.timeoutMs ?? 60_000,
    );
    const parsed = JSON.parse(out) as { hash?: string; chain_id?: number };
    if (parsed.chain_id !== call.chainId || typeof parsed.hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(parsed.hash)) {
      throw new CommerceError('payment_failed', 'the signer returned an unexpected transaction');
    }
    return { hash: parsed.hash };
  }

  async transfer(
    call: { chainId: 8453 | 84532; asset: 'usdc' | 'native'; to: string; amountUnits: string },
    walletId: string,
  ): Promise<{ hash: string }> {
    if (!WALLET_ID.test(walletId)) {
      throw new CommerceError('invalid_input', 'a wallet id is required to sign a transfer');
    }
    if (call.chainId !== 8453 && call.chainId !== 84532) {
      throw new CommerceError('invalid_input', 'a transfer signs on Base mainnet or Base Sepolia only');
    }
    if (!/^0x[0-9a-fA-F]{40}$/.test(call.to)) {
      throw new CommerceError('invalid_input', 'a transfer needs a Base address to pay');
    }
    if (!/^[1-9]\d{0,20}$/.test(call.amountUnits)) {
      throw new CommerceError('invalid_input', 'a transfer needs a positive whole amount');
    }
    const out = await runSignerScript(
      this.#options.script,
      JSON.stringify({
        kind: 'transfer',
        wallet_id: walletId,
        chain_id: call.chainId,
        asset: call.asset,
        to: call.to,
        amount_units: call.amountUnits,
      }),
      this.#options.timeoutMs ?? 60_000,
    );
    const parsed = JSON.parse(out) as { hash?: string; chain_id?: number };
    if (parsed.chain_id !== call.chainId || typeof parsed.hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(parsed.hash)) {
      throw new CommerceError('payment_failed', 'the signer returned an unexpected transfer');
    }
    return { hash: parsed.hash };
  }
}

/**
 * The script lives beside this package in a checkout and at `/app/integrations/privy`
 * in the container, so the first one that exists is the one to run.
 */
export function findSignerScript(name: string): string {
  const candidates = [
    path.resolve(import.meta.dirname, '../../../integrations/privy', name),
    path.resolve(process.cwd(), 'integrations/privy', name),
    path.resolve('/app/integrations/privy', name),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? (candidates[0] as string);
}

/**
 * A signer only when the operator pointed us at one. Without it the mock network
 * still works and mainnet refuses in plain words rather than failing halfway.
 */
export function privySignerFromEnv(env: NodeJS.ProcessEnv = process.env): StockSigner | null {
  const configured = String(env.STOCKS_SIGNER_SCRIPT ?? '').trim();
  const script = configured || findSignerScript('send-stock-swap.mjs');
  if (!configured && !env.PRIVY_APP_ID) return null;
  return new PrivyStockSigner({ script });
}
