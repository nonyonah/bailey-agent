/**
 * The WhatsApp templates, and the message that fills one in.
 *
 * Free-form text only reaches a person inside the 24-hour window. Anything that
 * has to arrive after a quiet day — an approval link, an order update, a stock
 * fill — goes as one of these, which Meta has to approve first. Each link
 * template's button points at this service's /a/{token} redirect: WhatsApp's
 * buttons take a dynamic suffix, never a whole URL, so the real Agentcard link
 * sits behind a token only our own message knows.
 */
import type { TemplateMessage } from './client.ts';

export type TemplateName =
  | 'approval_link'
  | 'add_card_link'
  | 'order_update'
  | 'payment_update'
  | 'repeat_grant_link'
  | 'stock_update'
  | 'transfer_instruction'
  | 'daily_briefing';

export interface TemplateDefinition {
  readonly name: TemplateName;
  readonly category: 'UTILITY' | 'MARKETING';
  readonly language: string;
  /** The message body, with {{1}}, {{2}} … in the order the values go in. */
  readonly body: string;
  /** One sample for every placeholder, as Meta asks for at submission. */
  readonly samples: readonly string[];
  /** True when the template carries a URL button pointing at /a/{token}. */
  readonly linkButton: boolean;
}

export const TEMPLATES: Record<TemplateName, TemplateDefinition> = {
  approval_link: {
    name: 'approval_link',
    category: 'UTILITY',
    language: 'en_US',
    body: 'Your Bailey order at {{1}} is waiting for your approval: {{2}}, {{3}}. Open this link before {{4}} to approve it with your passkey — nothing is charged before you do.',
    samples: ['Chowdeck', '2 × AA batteries', '₦4,200', '14:30'],
    linkButton: true,
  },
  add_card_link: {
    name: 'add_card_link',
    category: 'UTILITY',
    language: 'en_US',
    body: 'Bailey needs a card saved in your vault before it can pay for {{1}}. Open this link to add one and set its rules — nothing is charged until you approve each purchase.',
    samples: ['Chowdeck'],
    linkButton: true,
  },
  order_update: {
    name: 'order_update',
    category: 'UTILITY',
    language: 'en_US',
    body: 'Update on your Bailey order {{1}}: {{2}}. {{3}}',
    samples: ['#A1B2C3', 'Placed at Chowdeck', 'Delivery PIN 4821 — the rider asks for it at the door'],
    linkButton: false,
  },
  payment_update: {
    name: 'payment_update',
    category: 'UTILITY',
    language: 'en_US',
    body: 'Payment update for your Bailey order {{1}}: {{2}}.',
    samples: ['#A1B2C3', 'the card was declined, so nothing was charged'],
    linkButton: false,
  },
  repeat_grant_link: {
    name: 'repeat_grant_link',
    category: 'UTILITY',
    language: 'en_US',
    body: 'Your repeat buy for {{1}} needs your passkey. Open this link to approve a grant of up to {{2}} per order — it runs only within the terms you approve.',
    samples: ['2 packs of AA batteries', '₦7,000'],
    linkButton: true,
  },
  stock_update: {
    name: 'stock_update',
    category: 'UTILITY',
    language: 'en_US',
    body: 'Stock update for {{1}}: {{2}}.',
    samples: ['AAPLc', 'your buy filled at $231.40'],
    linkButton: false,
  },
  transfer_instruction: {
    name: 'transfer_instruction',
    category: 'UTILITY',
    language: 'en_US',
    body: 'Your transfer of {{1}} is ready. Open this link to approve it with your passkey, then send {{2}} to {{3}}.',
    samples: ['$25.00 USDC', '$24.70 USDC', '0x1234…abcd'],
    linkButton: true,
  },
  daily_briefing: {
    name: 'daily_briefing',
    category: 'MARKETING',
    language: 'en_US',
    body: 'Your Bailey briefing for {{1}}: {{2}}. Reply STOP to stop these messages.',
    samples: ['23 December', 'flights from Lagos are down 12% this week'],
    linkButton: false,
  },
};

export function templateNames(): TemplateName[] {
  return Object.keys(TEMPLATES) as TemplateName[];
}

/**
 * One template message, filled in. Every placeholder must have a value: Meta
 * refuses a template whose parameters do not match, and an empty parameter
 * lands as a blank in the person's message rather than a missing one.
 */
export function templateMessage(input: {
  readonly name: TemplateName;
  readonly values?: readonly string[];
  readonly linkToken?: string;
}): TemplateMessage {
  const definition = TEMPLATES[input.name];
  const values = input.values ?? [];
  if (values.length !== definition.samples.length) {
    throw new Error(`${definition.name} takes ${definition.samples.length} values, got ${values.length}`);
  }
  if (values.some((value) => value.trim() === '')) {
    throw new Error(`${definition.name} has an empty value`);
  }
  const components: unknown[] = [
    { type: 'body', parameters: values.map((text) => ({ type: 'text', text: text.slice(0, 1024) })) },
  ];
  if (definition.linkButton) {
    const token = input.linkToken ?? '';
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(token)) {
      throw new Error(`${definition.name} needs a link token for its button`);
    }
    components.push({
      type: 'button',
      sub_type: 'url',
      index: '0',
      parameters: [{ type: 'text', text: token }],
    });
  }
  return { name: definition.name, language: definition.language, components };
}

/** The template as Meta's template API wants it created, for the operator to submit. */
export function templateSubmission(name: TemplateName, publicUrl: string) {
  const definition = TEMPLATES[name];
  const components: unknown[] = [
    { type: 'BODY', text: definition.body, example: { body_text: [definition.samples.slice()] } },
  ];
  if (definition.linkButton) {
    const base = publicUrl.replace(/\/$/, '');
    if (base === '') throw new Error('AGENT_PUBLIC_URL is needed for a link template');
    components.push({
      type: 'BUTTONS',
      buttons: [{ type: 'URL', text: 'Open', url: `${base}/a/{{1}}` }],
    });
  }
  return {
    name: definition.name,
    language: definition.language,
    category: definition.category,
    components,
  };
}
