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
/** How long a signed link may authorize replacing the passkey on its domain. */
export const PASSKEY_RESET_WINDOW_MS = 10 * 60_000;
/** How long an approved transfer waits for the send that claims it. */
export const APPROVAL_WINDOW_MS = 5 * 60_000;

export interface PasskeyOrigin {
  /** The bare origin the page is served from, e.g. https://bailey.riftlabs.xyz */
  readonly origin: string;
}

/**
 * The signed link a page was opened from, as the enrolment needs it: a stable
 * binding for the exact link (its signature hash) and whether this link is the
 * passkey management link — the only one allowed to create or replace a passkey.
 */
export interface RegistrationLink {
  readonly binding: string;
  readonly mayEnroll: boolean;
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
   * Authorize one replacement of the passkey on this domain from the signed
   * passkey link. It does not delete the existing passkey: the old one keeps
   * working until a new one verifies, and the authorization is spent then. The
   * link itself can arm this once and never re-arm it; the authorization also
   * cannot outlive the link that asked for it.
   */
  async authorizeReset(
    userRefHash: string,
    link: { readonly sig: string; readonly until: number },
  ): Promise<'authorized' | 'pending' | 'used'> {
    const now = this.#now();
    const expiresAt = Math.min(now + PASSKEY_RESET_WINDOW_MS, link.until * 1000);
    if (expiresAt <= now) {
      throw new CommerceError('quote_expired', 'this link has expired; open a fresh passkey link');
    }
    const linkHash = createHash('sha256').update(link.sig).digest('hex');
    return this.#store.authorizePasskeyReset(userRefHash, this.#rpID, expiresAt, linkHash, now);
  }

  /**
   * The options the page hands to `navigator.credentials.create`. A passkey is
   * made for one site, so a person can enrol one on each domain that serves
   * their pages; only a passkey already made for this site is refused, unless
   * the signed link authorized replacing it.
   */
  async registrationOptions(userRefHash: string, link?: RegistrationLink): Promise<{ challengeId: string; options: unknown }> {
    // Creating or replacing a passkey is only offered from the passkey
    // management link itself: an order, grant, card or payment link is minted
    // for something else and sent in chat, and must never be able to enrol the
    // credential that approves it. Replacing an existing passkey also needs the
    // reset that same link armed and that is still live.
    if (link?.mayEnroll !== true) {
      throw new CommerceError('forbidden', 'a passkey can only be created from the passkey link itself, not from a payment or card link; ask Bailey for your passkey link');
    }
    if (await this.#store.stockPasskey(userRefHash, this.#rpID)) {
      const armedByThisLink = await this.#store.passkeyResetPending(userRefHash, this.#rpID, this.#now(), link.binding);
      if (!armedByThisLink) {
        throw new CommerceError('conflict', 'this person already has a passkey for this address; replace it from the passkey link first');
      }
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
      // The challenge belongs to the link that asked for it: verifying it with
      // another link's signature is refused below.
      subject: link === undefined ? null : `link:${link.binding}`,
      expiresAt: this.#now() + CHALLENGE_MS,
    });
    return { challengeId: id, options };
  }

  async verifyRegistration(userRefHash: string, challengeId: string, response: RegistrationResponseJSON, link?: RegistrationLink): Promise<void> {
    // A first enrolment is only accepted from the passkey management link,
    // bound to that link's signature like a replacement.
    if (link?.mayEnroll !== true) {
      throw new CommerceError('forbidden', 'a passkey can only be created from the passkey link itself, not from a payment or card link; ask Bailey for your passkey link');
    }
    const stored = await this.#store.takeStockChallenge(challengeId, userRefHash, this.#now());
    if (!stored || stored.kind !== 'register') {
      throw new CommerceError('approval_required', 'that enrollment expired; open the page again');
    }
    if (stored.subject !== null && stored.subject !== undefined && stored.subject !== `link:${link?.binding ?? ''}`) {
      throw new CommerceError('approval_required', 'this enrollment was started from a different link; open the page again');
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
    const enrollment = {
      userRefHash,
      rpId: this.#rpID,
      credentialId: verified.registrationInfo.credential.id,
      publicKey: verified.registrationInfo.credential.publicKey,
      counter: verified.registrationInfo.credential.counter,
      transports: response.response.transports ?? [],
      now: this.#now(),
    };
    // A plain enrollment never replaces a passkey that is already there: a
    // second tab, or a replayed link, cannot overwrite the person's passkey.
    // Saving it also retires any legacy row in the same write.
    if (await this.#store.saveStockPasskey(enrollment)) return;
    // Replacing one needs the live authorization the passkey link armed, spent
    // here so it can replace once and not again.
    if (!(await this.#store.claimPasskeyReset(userRefHash, this.#rpID, this.#now(), link.binding))) {
      throw new CommerceError('conflict', 'this person already has a passkey for this address; nothing was replaced');
    }
    if (!(await this.#store.replaceStockPasskey(enrollment))) {
      throw new CommerceError('conflict', 'the passkey on this address changed while it was being replaced; nothing was replaced');
    }
  }

  /**
   * The passkeys that can answer a ceremony on this site: the ones made here,
   * and any saved before domains were recorded (the authenticator itself only
   * offers a credential on the site it was made for, and the assertion is
   * verified against this site's own rpID).
   */
  async #candidates(userRefHash: string): Promise<StoredPasskey[]> {
    const all = await this.#store.stockPasskeys(userRefHash);
    return all.filter((passkey) => passkey.rpId === this.#rpID || passkey.rpId === '');
  }

  /** The options the page hands to `navigator.credentials.get`, bound to one subject. */
  async approvalOptionsFor(userRefHash: string, subject: string): Promise<{ challengeId: string; options: unknown }> {
    const candidates = await this.#candidates(userRefHash);
    if (candidates.length === 0) {
      throw new CommerceError('approval_required', 'this person has no passkey yet on this address: create your passkey from the passkey link Bailey sent first');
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
    // A passkey saved before domains were recorded carries no domain; the
    // assertion still has to verify against this site's own rpID, which only
    // succeeds when it was made for this site.
    if (passkey.rpId !== this.#rpID && passkey.rpId !== '') {
      throw new CommerceError('approval_required', `this passkey was made for ${passkey.rpId}; create a passkey on this address to approve here`, {
        passkey_domain: passkey.rpId,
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
