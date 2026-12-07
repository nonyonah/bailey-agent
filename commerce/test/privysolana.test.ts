import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import { PrivySolanaWallet, authorizationSignature, privySolanaFromEnv, SOLANA_MAINNET } from '../src/payments/privysolana.ts';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

function verifies(jwt: string): boolean {
  const [header, payload, signature] = jwt.split('.');
  const verifier = createVerify('SHA256');
  verifier.update(`${header}.${payload}`);
  return verifier.verify(publicKey, Buffer.from(String(signature).replaceAll('-', '+').replaceAll('_', '/'), 'base64'));
}

describe('privy solana', () => {
  it('signs an authorization jwt that verifies against its own key', () => {
    const jwt = authorizationSignature(pem, 'app_123', 'https://api.privy.io/v1/wallets', '{"chain_type":"solana"}');
    assert.equal(jwt.split('.').length, 3);
    assert.equal(verifies(jwt), true);
    const payload = JSON.parse(Buffer.from(jwt.split('.')[1]!.replaceAll('-', '+').replaceAll('_', '/'), 'base64').toString());
    assert.equal(payload.aud, 'app_123');
    assert.equal(payload.iss, 'privy.io');
  });

  it('sends the prepared transaction to the wallet rpc and returns the chain hash', async () => {
    const calls: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
    const fake = (async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body ?? ''), headers: (init?.headers ?? {}) as Record<string, string> });
      return new Response(JSON.stringify({ method: 'signAndSendTransaction', data: { hash: 'sig123', transaction_id: 'tx_1' } }), { status: 200 });
    }) as typeof fetch;
    const wallet = new PrivySolanaWallet({ appId: 'app_123', appSecret: 'secret', authorizationKey: pem, walletId: 'w_1', fetchImpl: fake });
    const result = await wallet.signAndSend('BASE64TX');
    assert.equal(result.signature, 'sig123');
    assert.match(calls[0]!.url, /\/wallets\/w_1\/rpc$/);
    const body = JSON.parse(calls[0]!.body);
    assert.equal(body.method, 'signAndSendTransaction');
    assert.equal(body.caip2, SOLANA_MAINNET);
    assert.equal(body.params.transaction, 'BASE64TX');
    assert.ok(calls[0]!.headers['privy-authorization-signature']);
  });

  it('refuses to exist without a wallet id or authorization key', () => {
    assert.throws(() => new PrivySolanaWallet({ appId: 'a', appSecret: 'b', authorizationKey: '', walletId: 'w' }), /authorization key/);
    assert.throws(() => new PrivySolanaWallet({ appId: 'a', appSecret: 'b', authorizationKey: pem, walletId: '' }), /wallet id/);
  });

  it('stays off until the environment carries every piece', () => {
    assert.equal(privySolanaFromEnv({} as NodeJS.ProcessEnv), null);
    assert.equal(privySolanaFromEnv({ PRIVY_APP_ID: 'a', PRIVY_APP_SECRET: 'b' } as NodeJS.ProcessEnv), null);
    const built = privySolanaFromEnv({ PRIVY_APP_ID: 'a', PRIVY_APP_SECRET: 'b', PRIVY_AUTHORIZATION_PRIVATE_KEY: pem, PRIVY_SOLANA_WALLET_ID: 'w_1' } as NodeJS.ProcessEnv);
    assert.ok(built);
  });
});
