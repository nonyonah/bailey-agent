/**
 * Crossmint's own words when the card form or the approval cannot run are a
 * wall of auth detail; say what the operator has to change.
 */
export const explainCrossmint = (message: string, jwksUrl?: string): string => {
  if (/payment-methods\.create|required scopes/i.test(message)) {
    return "Crossmint's client API key is missing the payment-methods scopes. In the Crossmint console, edit the client key to add payment-methods.create, payment-methods.read and payment-methods.update (and add this site's origin), then reload this page.";
  }
  if (/Invalid JWT|server'-side API key|usage origin 'client'|requires a 'server'-side/i.test(message)) {
    const where = jwksUrl ?? "this deployment's /.well-known/jwks.json";
    return `Crossmint could not verify Bailey's user token. In the Crossmint console, open API Keys → JWT authentication, choose Custom tokens and set the JWKS URL to ${where} (the deployment must also have CROSSMINT_JWT_PRIVATE_KEY set), then reload this page.`;
  }
  return message;
};
