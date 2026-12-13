/**
 * What we publish for a store that speaks UCP.
 *
 * A storefront fetches this document before it accepts a call, so a malformed
 * one is not cosmetic: it is the difference between a UCP merchant answering and
 * the resolver falling back to a browser. The checks are the ones the store
 * makes -- a dated version, a services map, and every capability at that exact
 * version.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { agentProfile, AGENT_PROFILE_PATH } from '../src/merchants/ucp/profile.ts';
import { UCP_VERSION } from '../src/merchants/ucp/client.ts';

describe('the agent profile we publish', () => {
  it('lives where a store looks for it', () => {
    assert.equal(AGENT_PROFILE_PATH, '/.well-known/agent.json');
  });

  it('declares a dated version', () => {
    const document = agentProfile() as { ucp: { version: string } };
    assert.match(document.ucp.version, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(document.ucp.version, UCP_VERSION);
  });

  it('declares every capability at that one version, which is what a store intersects', () => {
    const document = agentProfile() as {
      ucp: { version: string; capabilities: Record<string, { version: string }[]> };
    };
    const names = Object.keys(document.ucp.capabilities);
    assert.ok(names.includes('dev.ucp.shopping.cart'));
    assert.ok(names.includes('dev.ucp.shopping.checkout'));
    assert.ok(names.includes('dev.ucp.shopping.catalog.search'));
    for (const entries of Object.values(document.ucp.capabilities)) {
      assert.equal(entries.length, 1);
      assert.equal(entries[0]?.version, document.ucp.version);
    }
  });

  it('claims nothing about payments, because we hand out no handler', () => {
    const document = agentProfile() as { ucp: { payment_handlers: Record<string, unknown> } };
    assert.deepEqual(document.ucp.payment_handlers, {});
  });

  it('carries no identity, key or endpoint of ours', () => {
    const text = JSON.stringify(agentProfile());
    assert.ok(!text.includes('apiKey'));
    assert.ok(!text.includes('token'));
    assert.ok(!text.includes('secret'));
  });
});
