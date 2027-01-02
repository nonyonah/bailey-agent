/**
 * What the person is told when the store's checkout rejects the card and asks
 * how to proceed: the store's own words, the choices it offered, the vault's
 * add-card page for another card, and the store's own link for paying there.
 */

export interface CardDeclineChoice {
  readonly value: string;
  readonly label: string;
}

export interface CardDeclineInput {
  /** The store's own words for the rejected payment, when its question quoted them. */
  readonly declineMessage: string | null;
  /** The store's question, when it asked one. */
  readonly question: string | null;
  /** The choices the checkout offered, in its own order. */
  readonly choices: readonly CardDeclineChoice[];
  /** The store's own page, for a person who would rather pay there themselves. */
  readonly handoffUrl: string | null;
  /** The vault's add-card page, when one was minted for this person. */
  readonly addCardUrl: string | null;
}

function storeWords(input: CardDeclineInput): string {
  return input.declineMessage ?? input.question ?? 'the card payment was rejected';
}

function isCardChoice(choice: CardDeclineChoice): boolean {
  return choice.value === 'same_card' || choice.value === 'other_card';
}

/** The message the person reads, ready to send as it stands. */
export function cardDeclineSay(input: CardDeclineInput): string {
  const lines: string[] = [
    `The card was rejected. The store’s checkout says: “${storeWords(input)}”`,
    'The checkout then asked how to proceed, with these choices:',
  ];
  for (const choice of input.choices.filter(isCardChoice)) {
    lines.push(choice.value === 'other_card' && input.addCardUrl !== null
      ? `- **${choice.label}** (add one to your vault first — I sent you a link)`
      : `- **${choice.label}**`);
  }
  const methods = input.choices.filter((choice) => !isCardChoice(choice));
  if (methods.length > 0) lines.push(`- ${methods.map((choice) => `**${choice.label}**`).join(', ')}`);
  if (input.handoffUrl !== null) lines.push('- **Pay on the store’s own page yourself** — I sent you the store’s link');
  return lines.join('\n');
}

/** What the caller does next: ask the person, then answer the checkout's question. */
export function cardDeclineNext(input: CardDeclineInput & { readonly answerKey: string }): string {
  const listed = input.choices.map((choice) => `${choice.label} (${choice.value})`).join('; ');
  const parts: string[] = [
    `The card was rejected. The store’s checkout says: “${storeWords(input)}”`,
    `Crossmint then asked how to proceed, with these choices: ${listed}.`,
    'Tell the person the card was rejected, quote the store’s words, and list these choices as they stand.',
  ];
  if (input.addCardUrl !== null && input.choices.some((choice) => choice.value === 'other_card')) {
    parts.push('To use a different card, send them the add-card link (add_card_url) as a message of its own so they add one to the vault first, then they pick Use a different card.');
  }
  if (input.handoffUrl !== null) {
    parts.push('If they would rather pay on the store’s own page themselves, send them the store link (handoff_url) as a message of its own and stop: nothing is charged by Bailey and nothing is ordered.');
  }
  parts.push(`When they pick one of the checkout’s choices, quote the same link again with answers { "${input.answerKey}": "<value>" } and call POST /v1/orders/:id/pay-vault with this same order id. Nothing was ordered and the order is still open; do not start a new order.`);
  return parts.join(' ');
}
