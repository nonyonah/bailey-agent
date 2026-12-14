/**
 * Privy wants an authorization key as base64 PKCS#8 DER, while `openssl genpkey`
 * writes a PEM. Both are the same key, so the PEM's body is handed over as it is:
 * stripping the header is the whole conversion.
 *
 * A key that is not one of those two is treated as absent rather than sent. These
 * wallets belong to the app, so the authorization is optional; forwarding a value
 * a dashboard mangled — quotes kept, a line broken, a copy cut short — makes Privy
 * refuse every request, which reads as a broken rail rather than a bad paste.
 */

/** The P-256 OID inside a PKCS#8 EC private key: id-ecPublicKey. */
const P256_OID = Buffer.from([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07]);

function unquote(text) {
  // A dashboard may store the value with its quotes, and one may keep a PEM's line
  // breaks as literal backslash-n; neither is the key, both are one step from it.
  const unescaped = text.replace(/\\n/g, '\n');
  const quotes = [`'`, '"', '`'];
  if (unescaped.length >= 2 && quotes.includes(unescaped[0]) && unescaped[unescaped.length - 1] === unescaped[0]) {
    return unescaped.slice(1, -1).trim();
  }
  return unescaped;
}

function decodedKey(text) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text) || text.length % 4 !== 0) return null;
  let bytes;
  try {
    bytes = Buffer.from(text, 'base64');
  } catch {
    return null;
  }
  // A PKCS#8 or SEC1 EC key is a DER SEQUENCE and carries the P-256 curve OID.
  if (bytes.length < 100 || bytes[0] !== 0x30) return null;
  if (!bytes.includes(P256_OID)) return null;
  return text;
}

/** The key as Privy reads it, or null when there is no usable key. */
export function authorizationKey(env = process.env) {
  const raw = unquote(String(env.PRIVY_AUTHORIZATION_PRIVATE_KEY ?? '').trim());
  if (!raw) return null;
  if (raw.includes('-----BEGIN')) {
    const body = raw.replace(/-----(BEGIN|END)[^-]+-----/g, '').replace(/\s+/g, '');
    return decodedKey(body);
  }
  return decodedKey(raw);
}

/**
 * Only a wallet behind a key quorum needs a signed authorization. Sending a
 * placeholder along would be worse than sending nothing, so the context is empty
 * unless there is a key that could actually sign.
 */
export function authContext(env = process.env) {
  const key = authorizationKey(env);
  if (!key) return {};
  return { authorization_context: { authorization_private_keys: [key] } };
}

/**
 * What went wrong, in words that carry no request detail. Privy's own message can
 * quote the body it refused, so only its status and short code travel.
 */
/** The short codes Privy uses, in words a person can act on. */
const REASONS = {
  transaction_broadcast_failure: 'the chain refused it — a wallet with no gas cannot pay its own fee',
  wallet_not_found: 'the wallet this deployment signed with does not exist',
  invalid_request: 'the request shape was not one Privy accepts',
  insufficient_funds: 'the wallet does not hold enough to pay for this',
};

/** Privy's own code, which arrives inside a JSON body rather than on the error. */
function providerCode(error) {
  const direct = typeof error?.code === 'string' && /^[a-z_]{1,64}$/i.test(error.code) ? error.code : null;
  if (direct) return direct;
  const body = error?.error;
  const text = typeof body === 'string' ? body : '';
  // The message is "400 {\"error\":\"…\",\"code\":\"…\"}", so the code is in the JSON it embeds.
  const match = /"code"\s*:\s*"([a-z_]{1,64})"/i.exec(text);
  return match ? match[1] : null;
}

export function signerFailure(error) {
  const status = typeof error?.status === 'number' ? error.status : null;
  const code = providerCode(error);
  if (code && REASONS[code]) return `Privy refused the request (${status ?? 'error'} ${code}): ${REASONS[code]}`;
  if (status && code) return `Privy refused the request (${status} ${code})`;
  if (status) return `Privy refused the request (${status})`;
  if (error?.name === 'TypeError' || /fetch failed|ENOTFOUND|ECONN|ETIMEDOUT/i.test(String(error?.message ?? ''))) {
    return 'Privy could not be reached';
  }
  return 'The signer could not complete the request';
}
