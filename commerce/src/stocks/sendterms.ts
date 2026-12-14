/**
 * A transfer's exact terms, and what the person's passkey saw.
 *
 * The terms are canonical, so the same request always hashes to the same value:
 * an approval is for one chain, one asset, one recipient and one amount, and a
 * different transfer cannot ride on it. Nothing here touches a key; this module
 * only answers "what exactly is being approved".
 */
import { createHash } from 'node:crypto';
import { canonicalJson } from '../core/ids.ts';

export interface SendTerms {
  readonly chain: 'base' | 'solana';
  readonly asset: 'usdc' | 'native';
  readonly to: string;
  readonly amount: string;
}

/** A recipient is compared as the chain will read it, not as it was typed. */
export function normaliseTerms(input: SendTerms): SendTerms {
  const to = input.chain === 'base' ? input.to.toLowerCase() : input.to;
  return { chain: input.chain, asset: input.asset, to, amount: input.amount };
}

export function termsHash(terms: SendTerms): string {
  return createHash('sha256').update(canonicalJson(normaliseTerms(terms))).digest('hex');
}

/** Which asset a person is approving, in the words the page uses. */
export function describeTerms(terms: SendTerms): string {
  const symbol = terms.asset === 'usdc' ? 'USDC' : terms.chain === 'base' ? 'ETH' : 'SOL';
  return `${terms.amount} ${symbol} on ${terms.chain === 'base' ? 'Base' : 'Solana'}`;
}
