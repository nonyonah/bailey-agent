import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ClerkPeople, People } from '../src/identity.ts';
import { AgentStore } from '../src/store.ts';

interface ClerkCall {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly body: Record<string, unknown> | null;
}

interface FakeClerk {
  readonly apiBase: string;
  readonly calls: ClerkCall[];
  readonly close: () => Promise<void>;
}

async function fakeClerk(initial: {
  byExternal?: Record<string, string>;
  byPhone?: Record<string, string | { id: string; verified: boolean }>;
  refuse?: boolean;
} = {}): Promise<FakeClerk> {
  const byExternal = new Map(Object.entries(initial.byExternal ?? {}));
  const byPhone = new Map(Object.entries(initial.byPhone ?? {}));
  const calls: ClerkCall[] = [];
  let minted = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const body = chunks.length === 0 ? null : (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      calls.push({ method: req.method ?? 'GET', url: `${url.pathname}${url.search}`, authorization: req.headers.authorization, body });
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (initial.refuse) return send(422, { errors: [{ message: 'form_identifier_exists', long_message: 'This phone number already exists' }] });
      if (req.method === 'GET' && url.pathname === '/users') {
        const external = url.searchParams.get('external_id');
        const phone = url.searchParams.get('phone_number');
        if (external !== null) {
          const id = byExternal.get(external);
          return send(200, id === undefined ? [] : [{ id }]);
        }
        if (phone !== null) {
          const entry = byPhone.get(phone);
          if (entry === undefined) return send(200, []);
          const id = typeof entry === 'string' ? entry : entry.id;
          const verified = typeof entry === 'string' ? true : entry.verified;
          // Clerk's own shape: each number carries `verification.status`.
          return send(200, [{ id, phone_numbers: [{ phone_number: phone, verification: { status: verified ? 'verified' : 'unverified' } }] }]);
        }
        return send(200, []);
      }
      if (req.method === 'POST' && url.pathname === '/users') {
        minted += 1;
        const id = `user_minted_${minted}`;
        const external = typeof body?.external_id === 'string' ? body.external_id : '';
        const phone = Array.isArray(body?.phone_number) ? String((body?.phone_number as unknown[])[0] ?? '') : '';
        if (external !== '') byExternal.set(external, id);
        if (phone !== '') byPhone.set(phone, id);
        return send(200, { id, external_id: external || null });
      }
      send(404, { errors: [{ message: 'not found' }] });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    apiBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

// One database for the file: PGlite is Postgres compiled to WebAssembly, and
// starting it per test is the slowest thing here.
let directory = '';
let store: AgentStore;

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'bailey-agent-identity-'));
  store = await AgentStore.open(path.join(directory, 'agent.db'));
});

after(async () => {
  await store.close();
  await rm(directory, { recursive: true, force: true });
});

describe('who a WhatsApp number is', () => {
  it('mints a Clerk user for a number that never wrote, links it, and never asks Clerk again', async () => {
    const clerk = await fakeClerk();
    try {
      const people = new People({ store, clerk: new ClerkPeople({ secretKey: 'sk_test_abc', apiBase: clerk.apiBase }) });
      const userRef = await people.ensure('2348012345678', 1000);
      assert.equal(userRef, 'user_minted_1');
      assert.equal(await store.identity('2348012345678'), 'user_minted_1');
      const minted = clerk.calls.find((call) => call.method === 'POST');
      assert.deepEqual(minted?.body, { external_id: 'wa:2348012345678', phone_number: ['+2348012345678'] });
      assert.equal(minted?.authorization, 'Bearer sk_test_abc');
      // The second message finds the alias in our own table: no Clerk call at all.
      const callsBefore = clerk.calls.length;
      assert.equal(await people.ensure('2348012345678', 2000), 'user_minted_1');
      assert.equal(clerk.calls.length, callsBefore);
    } finally {
      await clerk.close();
    }
  });

  it('links the number to the Clerk user that already carries it as a phone number', async () => {
    const clerk = await fakeClerk({ byPhone: { '+2348012345679': 'user_existing' } });
    try {
      const people = new People({ store, clerk: new ClerkPeople({ secretKey: 'sk_test_abc', apiBase: clerk.apiBase }) });
      assert.equal(await people.ensure('2348012345679', 1000), 'user_existing');
      assert.equal(clerk.calls.some((call) => call.method === 'POST'), false);
      assert.equal(await store.identity('2348012345679'), 'user_existing');
    } finally {
      await clerk.close();
    }
  });

  it('never merges into a Clerk user whose phone number is not verified', async () => {
    const clerk = await fakeClerk({ byPhone: { '+2348012345680': { id: 'user_unverified', verified: false } } });
    try {
      const people = new People({ store, clerk: new ClerkPeople({ secretKey: 'sk_test_abc', apiBase: clerk.apiBase }) });
      const userRef = await people.ensure('2348012345680', 1000);
      assert.notEqual(userRef, 'user_unverified', 'an unverified number is not proof of who is writing');
      const minted = clerk.calls.find((call) => call.method === 'POST');
      assert.deepEqual(minted?.body, { external_id: 'wa:2348012345680' }, 'the new account is minted without the number');
    } finally {
      await clerk.close();
    }
  });

  it('finds the user by external_id first when Clerk already knows the alias', async () => {
    const clerk = await fakeClerk({ byExternal: { 'wa:2348012345670': 'user_alias' } });
    try {
      const people = new People({ store, clerk: new ClerkPeople({ secretKey: 'sk_test_abc', apiBase: clerk.apiBase }) });
      assert.equal(await people.ensure('2348012345670', 1000), 'user_alias');
      assert.equal(clerk.calls[0]?.url.startsWith('/users?external_id=wa%3A2348012345670'), true);
    } finally {
      await clerk.close();
    }
  });

  it('says Clerk’s own words when the mint is refused and the person cannot be found again', async () => {
    const clerk = await fakeClerk({ refuse: true });
    try {
      const clerkPeople = new ClerkPeople({ secretKey: 'sk_test_abc', apiBase: clerk.apiBase });
      await assert.rejects(() => clerkPeople.findOrCreate('2348012345671'), /Clerk refused.*This phone number already exists/);
    } finally {
      await clerk.close();
    }
  });

  it('treats the same phone number on another channel as the same person', async () => {
    const clerk = await fakeClerk();
    try {
      const people = new People({ store, clerk: new ClerkPeople({ secretKey: 'sk_test_abc', apiBase: clerk.apiBase }) });
      const first = await people.ensure('2348012345690', 1000);
      // The same number writes on iMessage: the same person, no second account.
      const second = await people.ensure('photon:imessage:+2348012345690', 2000);
      assert.equal(second, first);
      assert.equal(clerk.calls.filter((call) => call.method === 'POST').length, 1, 'one Clerk user for one number');
      assert.equal(await store.identity('photon:imessage:+2348012345690'), first);
    } finally {
      await clerk.close();
    }
  });

  it('joins a number that only has an older alias filed to the account that alias already belongs to', async () => {
    const clerk = await fakeClerk();
    try {
      await store.linkIdentity('photon:imessage:+2348012345691', 'user_legacy', 500);
      const people = new People({ store, clerk: new ClerkPeople({ secretKey: 'sk_test_abc', apiBase: clerk.apiBase }) });
      // WhatsApp digits and the canonical key both land on the existing person.
      assert.equal(await people.ensure('2348012345691', 1000), 'user_legacy');
      assert.equal(await store.identity('tel:+2348012345691'), 'user_legacy');
      assert.equal(await store.identity('2348012345691'), 'user_legacy');
      // A second channel for the same number joins them too, still without Clerk.
      assert.equal(await people.ensure('photon:whatsapp:+2348012345691', 2000), 'user_legacy');
      assert.equal(clerk.calls.length, 0, 'no second account minted for a known number');
    } finally {
      await clerk.close();
    }
  });

  it('heals a number that was already split across two accounts, and reads handles written without a plus', async () => {
    const clerk = await fakeClerk();
    try {
      await store.linkIdentity('2348012345692', 'user_first', 500);
      await store.linkIdentity('photon:whatsapp:+2348012345692', 'user_second', 600);
      const people = new People({ store, clerk: new ClerkPeople({ secretKey: 'sk_test_abc', apiBase: clerk.apiBase }) });
      // The second channel's alias already pointed at its own account: the split
      // joins the account the number's oldest alias belongs to instead of staying.
      assert.equal(await people.ensure('photon:whatsapp:+2348012345692', 1000), 'user_first');
      assert.equal(await store.identity('photon:whatsapp:+2348012345692'), 'user_first');
      assert.equal(await store.identity('2348012345692'), 'user_first');
      // A handle written without the plus, with spaces, is the same number.
      assert.equal(await people.ensure('photon:whatsapp:234 801 234 5692', 2000), 'user_first');
      assert.equal(await store.identity('tel:+2348012345692'), 'user_first');
      assert.equal(clerk.calls.length, 0, 'no second account minted for a known number');
    } finally {
      await clerk.close();
    }
  });

  it('never joins a number whose digits are only the tail of a longer number', async () => {
    const clerk = await fakeClerk();
    try {
      // A stranger's alias ends with the same digits as this number.
      await store.linkIdentity('photon:imessage:+12348012345693', 'user_stranger', 500);
      assert.equal(await store.identityByPhone('2348012345693'), null, 'a suffix is not the same number');
      assert.deepEqual(await store.phoneAliases('2348012345693'), []);
      assert.equal(await store.mergePhoneAliases('2348012345693', 'user_other'), 0, 'nothing is re-pointed by a suffix');
      assert.equal(await store.identity('photon:imessage:+12348012345693'), 'user_stranger');
      const people = new People({ store, clerk: new ClerkPeople({ secretKey: 'sk_test_abc', apiBase: clerk.apiBase }) });
      const userRef = await people.ensure('2348012345693', 1000);
      assert.notEqual(userRef, 'user_stranger', 'the stranger’s account is not joined');
      assert.equal(clerk.calls.filter((call) => call.method === 'POST').length, 1, 'the number gets its own account');
      assert.equal(await store.identity('photon:imessage:+12348012345693'), 'user_stranger', 'the stranger’s alias stays where it was');
      // The exact number still matches however it was written.
      assert.equal(await store.identityByPhone('2348012345693'), userRef);
      assert.deepEqual(
        (await store.phoneAliases('2348012345693')).map((entry) => entry.waId).sort(),
        ['2348012345693', 'tel:+2348012345693'].sort(),
      );
    } finally {
      await clerk.close();
    }
  });

  it('files a Photon person under their channel alias, with the phone number when the handle is one', async () => {
    const clerk = await fakeClerk();
    try {
      const people = new People({ store, clerk: new ClerkPeople({ secretKey: 'sk_test_abc', apiBase: clerk.apiBase }) });
      const userRef = await people.ensure('photon:imessage:+14155550123', 1000);
      assert.equal(userRef, 'user_minted_1');
      const minted = clerk.calls.find((call) => call.method === 'POST');
      assert.deepEqual(minted?.body, { external_id: 'photon:imessage:+14155550123', phone_number: ['+14155550123'] });
      // An iMessage email is a handle, not a phone number.
      await people.ensure('photon:imessage:sam@example.com', 2000);
      const email = clerk.calls.filter((call) => call.method === 'POST')[1];
      assert.deepEqual(email?.body, { external_id: 'photon:imessage:sam@example.com' });
    } finally {
      await clerk.close();
    }
  });
});
