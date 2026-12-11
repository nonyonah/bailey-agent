/**
 * Privy wants an authorization key as base64 PKCS#8 DER, while `openssl genpkey`
 * writes a PEM. Both are the same key, so the PEM's body is handed over as it is:
 * stripping the header is the whole conversion, and it stops a key that a person
 * pasted from a terminal from failing every request that carries it.
 */
export function authorizationKey(env = process.env) {
  const raw = String(env.PRIVY_AUTHORIZATION_PRIVATE_KEY ?? '').trim();
  if (!raw) return null;
  if (!raw.includes('-----BEGIN')) return raw;
  const body = raw.replace(/-----(BEGIN|END)[^-]+-----/g, '').replace(/\s+/g, '');
  return body.length > 0 ? body : null;
}

/**
 * Only a wallet behind a key quorum needs a signed authorization. Sending a
 * placeholder along would be worse than sending nothing, so the context is empty
 * unless there is a key to present.
 */
export function authContext(env = process.env) {
  const key = authorizationKey(env);
  if (!key || key.length < 32) return {};
  return { authorization_context: { authorization_private_keys: [key] } };
}
