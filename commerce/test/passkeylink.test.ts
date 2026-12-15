import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { passkeyLink, readApproveLink } from '../src/api/limitslink.ts';

const SECRET = 's'.repeat(40);
const HASH = `u_${'a'.repeat(22)}`;

const termsOf = (url: URL) => ({
  chain: url.searchParams.get('chain') ?? '',
  asset: url.searchParams.get('asset') ?? '',
  to: url.searchParams.get('to') ?? '',
  amount: url.searchParams.get('amount') ?? '',
});

describe('the link a person opens to create their passkey', async () => {
  it('points at the passkey page and names the person, nothing else', () => {
    const link = passkeyLink({ secret: SECRET, origin: 'https://bailey.test', userRefHash: HASH, now: 1_000_000 });
    const url = new URL(link.url);
    assert.equal(url.pathname, '/passkey');
    assert.equal(url.searchParams.get('u'), HASH);
    assert.match(url.searchParams.get('sig') ?? '', /^[0-9a-f]{40}$/);
    assert.equal(link.expires_at, new Date((1_000_000 / 1000 + 7 * 24 * 3600) * 1000).toISOString());
  });

  it('verifies against the terms it carries, so enrolment cannot be shown other ones', () => {
    const link = passkeyLink({ secret: SECRET, origin: 'https://bailey.test', userRefHash: HASH, now: 1_000_000 });
    const url = new URL(link.url);
    const read = readApproveLink({
      secret: SECRET,
      userRefHash: url.searchParams.get('u'),
      until: url.searchParams.get('until'),
      sig: url.searchParams.get('sig'),
      terms: termsOf(url),
      now: 1_000_000,
    });
    assert.equal(read.ok, true);
    const tampered = readApproveLink({
      secret: SECRET,
      userRefHash: url.searchParams.get('u'),
      until: url.searchParams.get('until'),
      sig: url.searchParams.get('sig'),
      terms: { ...termsOf(url), amount: '1.00' },
      now: 1_000_000,
    });
    assert.equal(tampered.ok, false);
  });

  it('refuses to mint for somebody who is nobody', () => {
    const link = passkeyLink({ secret: SECRET, origin: 'https://bailey.test', userRefHash: 'person-7', now: 1_000_000 });
    const url = new URL(link.url);
    const read = readApproveLink({
      secret: SECRET,
      userRefHash: url.searchParams.get('u'),
      until: url.searchParams.get('until'),
      sig: url.searchParams.get('sig'),
      terms: termsOf(url),
      now: 1_000_000,
    });
    assert.equal(read.ok, false);
  });
});
