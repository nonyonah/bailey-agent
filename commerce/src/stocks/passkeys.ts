/**
 * The person's passkey, and the two ceremonies it takes to use one.
 *
 * A transfer is approved by the person's own authenticator — Touch ID, Hello,
 * a security key — on a page this API serves. Nothing about the approval can be
 * typed by a model: it exists only after the authenticator signs a challenge
 * that this process minted, and it is bound to the exact terms the page showed.
 */
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { createHash, randomUUID } from 'node:crypto';
import { CommerceError } from '../core/errors.ts';
import type { Store, StoredPasskey } from '../core/store.ts';
import { termsHash, type SendTerms } from './sendterms.ts';

/** A challenge is good for ninety seconds; an approval, for the page's session. */
const CHALLENGE_MS = 90_000;
/** How long an approved transfer waits for the send that claims it. */
export const APPROVAL_WINDOW_MS = 5 * 60_000;

export interface PasskeyOrigin {
  /** The bare origin the page is served from, e.g. https://bailey.riftlabs.xyz */
  readonly origin: string;
}

export function passkeyOrigin(origin: string): PasskeyOrigin {
  const parsed = new URL(origin);
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    throw new Error('a passkey origin must be a bare origin');
  }
  if (parsed.protocol !== 'https:' && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
    throw new Error('a passkey origin must be https, or localhost for development');
  }
  return { origin: parsed.origin };
}

export class Passkeys {
  readonly #store: Store;
  readonly #origin: PasskeyOrigin;
  readonly #rpName: string;
  readonly #now: () => number;

  constructor(options: { store: Store; origin: PasskeyOrigin; rpName?: string; now?: () => number }) {
    this.#store = options.store;
    this.#origin = options.origin;
    this.#rpName = options.rpName ?? 'Bailey';
    this.#now = options.now ?? Date.now;
  }

  /** The site this ceremony belongs to: the domain the page is served from. */
  get #rpID(): string {
    return new URL(this.#origin.origin).hostname;
  }

  async #challenge(userRefHash: string, kind: 'register' | 'approve', subject: string | null, challenge: string) {
    await this.#store.saveStockChallenge({
      id: randomUUID(),
      userRefHash,
      kind,
      challenge,
      subject,
      expiresAt: this.#now() + CHALLENGE_MS,
    });
    return challenge;
  }

  /**
   * The options the page hands to `navigator.credentials.create`. A passkey is
   * made for one site, so a person can enrol one on each domain that serves
   * their pages; only a passkey already made for this site is refused.
   */
  async registrationOptions(userRefHash: string): Promise<{ challengeId: string; options: unknown }> {
    if (await this.#store.stockPasskey(userRefHash, this.#rpID)) {
      throw new CommerceError('conflict', 'this person already has a passkey for this address; remove it first to create a new one');
    }
    const options = await generateRegistrationOptions({
      rpName: this.#rpName,
      rpID: this.#rpID,
      userID: createHash('sha256').update(userRefHash).digest().subarray(0, 32),
      userName: 'Bailey wallet',
      userDisplayName: 'Bailey wallet',
      attestationType: 'none',
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
    });
    const id = randomUUID();
    await this.#store.saveStockChallenge({
      id,
      userRefHash,
      kind: 'register',
      challenge: options.challenge,
      subject: null,
      expiresAt: this.#now() + CHALLENGE_MS,
    });
    return { challengeId: id, options };
  }

  async verifyRegistration(userRefHash: string, challengeId: string, response: RegistrationResponseJSON): Promise<void> {
    const stored = await this.#store.takeStockChallenge(challengeId, userRefHash, this.#now());
    if (!stored || stored.kind !== 'register') {
      throw new CommerceError('approval_required', 'that enrollment expired; open the page again');
    }
    const verified = await verifyRegistrationResponse({
      response,
      expectedChallenge: stored.challenge,
      expectedOrigin: this.#origin.origin,
      expectedRPID: this.#rpID,
      requireUserVerification: true,
    });
    if (!verified.verified || !verified.registrationInfo) {
      throw new CommerceError('approval_required', 'the passkey could not be verified; nothing was enrolled');
    }
    await this.#store.saveStockPasskey({
      userRefHash,
      rpId: this.#rpID,
      credentialId: verified.registrationInfo.credential.id,
      publicKey: verified.registrationInfo.credential.publicKey,
      counter: verified.registrationInfo.credential.counter,
      transports: response.response.transports ?? [],
      now: this.#now(),
    });
  }

  /** The passkeys that can answer a ceremony on this site: the ones made here. */
  async #candidates(userRefHash: string): Promise<StoredPasskey[]> {
    const all = await this.#store.stockPasskeys(userRefHash);
    return all.filter((passkey) => passkey.rpId === this.#rpID);
  }

  /** The options the page hands to `navigator.credentials.get`, bound to one subject. */
  async approvalOptionsFor(userRefHash: string, subject: string): Promise<{ challengeId: string; options: unknown }> {
    const candidates = await this.#candidates(userRefHash);
    if (candidates.length === 0) {
      throw new CommerceError('approval_required', 'this person has no passkey yet on this address: create your passkey on this page first');
    }
    const options = await generateAuthenticationOptions({
      rpID: this.#rpID,
      allowCredentials: candidates.map((passkey) => ({ id: passkey.credentialId, transports: passkey.transports as never })),
      userVerification: 'required',
    });
    const id = randomUUID();
    await this.#store.saveStockChallenge({
      id,
      userRefHash,
      kind: 'approve',
      challenge: options.challenge,
      subject,
      expiresAt: this.#now() + CHALLENGE_MS,
    });
    return { challengeId: id, options };
  }

  /** The options the page hands to `navigator.credentials.get`. */
  async approvalOptions(userRefHash: string, terms: SendTerms): Promise<{ challengeId: string; options: unknown }> {
    return this.approvalOptionsFor(userRefHash, termsHash(terms));
  }

  /**
   * Verify one assertion against the subject its challenge was minted for. The
   * subject check is what keeps a page that was showing different terms from
   * approving these.
   */
  async verifyApprovalFor(
    userRefHash: string,
    challengeId: string,
    response: AuthenticationResponseJSON,
    subject: string,
    changed = 'the terms changed since the page was opened; nothing was approved',
  ): Promise<void> {
    const stored = await this.#store.takeStockChallenge(challengeId, userRefHash, this.#now());
    if (!stored || stored.kind !== 'approve') {
      throw new CommerceError('approval_required', 'that approval expired; open the page again');
    }
    if (stored.subject !== subject) {
      throw new CommerceError('approval_changed', changed);
    }
    // The assertion names the credential that signed it: that is the passkey to
    // check, whichever domain it was made on.
    const passkey = await this.#store.stockPasskeyByCredential(userRefHash, String(response.id ?? ''));
    if (!passkey) throw new CommerceError('approval_required', 'this person has no passkey for that credential; nothing was approved');
    if (passkey.rpId !== this.#rpID) {
      throw new CommerceError('approval_required', `this passkey was made for ${passkey.rpId === '' ? 'another address' : passkey.rpId}; create a passkey on this address to approve here`, {
        ...(passkey.rpId === '' ? {} : { passkey_domain: passkey.rpId }),
      });
    }
    const verified = await verifyAuthenticationResponse({
      response,
      expectedChallenge: stored.challenge,
      expectedOrigin: this.#origin.origin,
      expectedRPID: this.#rpID,
      requireUserVerification: true,
      credential: {
        id: passkey.credentialId,
        publicKey: new Uint8Array(passkey.publicKey),
        counter: passkey.counter,
        transports: passkey.transports as never,
      },
    });
    if (!verified.verified) {
      throw new CommerceError('approval_required', 'the passkey did not verify; nothing was approved');
    }
    await this.#store.bumpStockPasskey(userRefHash, verified.authenticationInfo.newCounter, passkey.credentialId);
  }

  /** Verify one assertion and, only then, record the send approval it carries. */
  async verifyApproval(
    userRefHash: string,
    challengeId: string,
    response: AuthenticationResponseJSON,
    terms: SendTerms,
  ): Promise<void> {
    const subject = termsHash(terms);
    await this.verifyApprovalFor(userRefHash, challengeId, response, subject, 'the transfer changed since the page was opened; nothing was approved');
    await this.#store.saveSendApproval(userRefHash, subject, this.#now());
  }

  /** Whether this person has enrolled a passkey on any domain. */
  async enrolled(userRefHash: string): Promise<boolean> {
    return (await this.#store.stockPasskey(userRefHash)) !== null;
  }

  /** Whether this person has a passkey they can use on this site. */
  async enrolledHere(userRefHash: string): Promise<boolean> {
    return (await this.#store.stockPasskey(userRefHash, this.#rpID)) !== null;
  }
}
