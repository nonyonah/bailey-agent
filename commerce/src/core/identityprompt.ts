/**
 * Why a person is asked to verify their identity, in words safe to send as-is.
 *
 * The check belongs to the card provider. Documents never come through chat, and
 * a local shop that takes its own payment does not need it.
 */
export const IDENTITY_WHY =
  'A flight, and any checkout that pays with a card issued in your name, needs the card provider to verify your identity first. Bailey never asks for your ID, selfie or documents in this chat. You finish that on the provider’s own page, and once it passes those checkouts can go through. Shops such as Chowdeck and Konga do not need it.';

/**
 * Whether a checkout that pays with a card in this person's name must wait.
 * A check that has not started, or that could not be read, does not wait:
 * that path is how the card account, and then the page, comes to exist.
 */
export function identityBlocksCheckout(status: string, hasLink: boolean): boolean {
  if (status === 'approved' || status === 'not_started' || status === 'unknown' || status === '') return false;
  if (hasLink) return true;
  return status === 'pending' || status === 'rejected';
}

/** What the agent should do with a status read, including the explanation. */
export function identityNextStep(status: string, hasLink: boolean): string {
  if (status === 'approved') {
    return 'Identity verification has already passed. Do not ask the person to do it again, and do not mention it unless they ask.';
  }
  if (status === 'pending') {
    return `${IDENTITY_WHY} Their check is under review with the provider. Ask them to wait, and do not send another link or collect documents in chat.`;
  }
  if (status === 'rejected') {
    return `${IDENTITY_WHY} The provider rejected the check. Say so plainly. Nothing that needs a card in their name can be booked until it passes. Do not collect documents in chat.`;
  }
  if (status === 'unread') {
    return `${IDENTITY_WHY} The provider did not return a page just now. Do not tell the person their status is unknown. Say the check could not be read, and that the page is the one a flight checkout asks for. Do not collect documents in chat.`;
  }
  if (hasLink) {
    return `${IDENTITY_WHY} Send the verification link as a message of its own, and explain why in those words before you answer anything else. Do not collect documents in chat. Once they say it is done, call identity again; do not start a flight checkout until it says approved.`;
  }
  return `${IDENTITY_WHY} There is no page to send yet. Explain why in those words. The page arrives at the first checkout that needs it, or once their card account exists. Do not collect documents in chat.`;
}
