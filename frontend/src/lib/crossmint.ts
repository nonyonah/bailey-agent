/**
 * The vault's own words when the card form or the approval cannot run are a
 * wall of auth detail; say what has to change, in words a page can show.
 */
export const explainVault = (message: string, jwksUrl?: string): string => {
  if (/payment-methods\.create|required scopes/i.test(message)) {
    return "Card saving is not set up on this deployment yet: the card vault's client key needs the payment-methods scopes and this site's origin. Reload once that is set.";
  }
  if (/Invalid JWT|server'-side API key|usage origin 'client'|requires a 'server'-side/i.test(message)) {
    const where = jwksUrl ?? "this deployment's /.well-known/jwks.json";
    return `The card vault could not verify Bailey's token. Point the vault's custom JWT authentication at ${where}, then reload this page.`;
  }
  if (/verification failed|verification_failed|not supported|VERIFICATION_NOT_SUPPORTED|could not be verified/i.test(message)) {
    return "Your card network did not finish its passkey check, so nothing was charged. Try once more; if it keeps failing, tell Bailey to pay with the saved card without the network's passkey.";
  }
  return message.replace(/\bCrossmint\b/g, "The card vault");
};
