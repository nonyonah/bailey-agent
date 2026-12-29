/**
 * A form field the person has to answer.
 *
 * Opencommerce does not invent a traveler. Neither does any adapter here: a name,
 * an email, a phone, a date or a time is asked, then passed in. A blank is a
 * question, never a guess.
 */
import { CommerceError } from '../core/errors.ts';

export interface AskedField {
  readonly field: string;
  readonly ask: string;
}

/** The sentence a tool returns when a form is waiting on the person. */
export function askFor(fields: readonly AskedField[], why: string): CommerceError {
  const missing = fields.map((field) => field.field);
  return new CommerceError('invalid_input', why, {
    needs: 'answer',
    ask: fields.map((field) => field.ask).join(' '),
    fields: missing,
  });
}

export const GUEST_FIELDS: readonly AskedField[] = [
  { field: 'name', ask: 'Ask their name, as it should appear on the booking.' },
  { field: 'email', ask: 'Ask the email the confirmation should go to.' },
  { field: 'phone', ask: 'Ask the phone number the cinema or airline should use.' },
];

/** A cinema guest form has separate first and last name boxes. */
export const CINEMA_GUEST_FIELDS: readonly AskedField[] = [
  { field: 'first_name', ask: 'Ask their first name, as the cinema form asks for it.' },
  { field: 'last_name', ask: 'Ask their last name, as the cinema form asks for it.' },
  { field: 'email', ask: 'Ask the email the confirmation should go to.' },
  { field: 'phone', ask: 'Ask the phone number the cinema should use.' },
];

export const SHOWING_FIELDS: readonly AskedField[] = [
  { field: 'film', ask: 'Ask which film.' },
  { field: 'date', ask: 'Ask which date.' },
  { field: 'time', ask: 'Ask which showing.' },
  { field: 'tickets', ask: 'Ask how many tickets.' },
  { field: 'ticket_type', ask: 'Ask which ticket types and how many of each, from the types the cinema page listed. One type is fine. The quantities must add up to the ticket count. Do not invent a type.' },
  { field: 'snack', ask: 'Ask which snacks and how many of each. One snack is fine. None is an answer if they do not want any. Do not invent a snack.' },
];

export const CINEMA_PAY_FIELDS: readonly AskedField[] = [
  {
    field: 'payment_method',
    ask: 'Show the summary first: film, date, time, ticket type, snack, first name, last name, email, phone, and the total the cinema page stated. Wait for their yes. Then ask whether they want to pay by card or by bank transfer — never choose for them. card means the person approves the exact total with their passkey on the approval link, then the card in their vault fills the cinema\'s own Nomba page, including the CVV; never ask for a card number or CVV in chat. account (bank transfer) means read the bank details on that same page and show those exactly as returned, and do not invent an account. Pass card or account, whichever they pick. After they pay either way, watch until it is paid or unsuccessful, and tell them which.',
  },
];

/** Genesis takes cards only, paid on Genesis's own payment page: there is no bank transfer and no vault card. */
export const GENESIS_PAY_FIELDS: readonly AskedField[] = [
  {
    field: 'payment_method',
    ask: 'Show the summary first: film, date, time, ticket type, snack, first name, last name, email, phone, and the total the cinema page stated. Wait for their yes. Then ask how they want to pay: Genesis can only be paid by card here, on Genesis\'s own payment page — never choose for them and do not offer bank transfer. Pass payment_method card. Never ask for a card number or CVV in chat. After they approve with their passkey, send them Genesis\'s payment page to pay on. After they pay, watch until it is paid or unsuccessful, and tell them which.',
  },
];
