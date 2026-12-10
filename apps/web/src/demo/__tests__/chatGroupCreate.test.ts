import { describe, expect, it } from 'bun:test';
import { createDemoFetchWithStore } from '../transport';
import { DemoStore } from '../store';

interface Person {
  userId: string;
  orgId: string;
  cookie: string;
}

async function createAuthedUser(store: DemoStore, orgId: string): Promise<Person> {
  const user = await store.contractFixtures().createUser({ orgId, role: 'member' });
  const token = `tok-${user.userId}`;
  store.createSession(token, user.userId, orgId);
  return { userId: user.userId, orgId, cookie: `achilles_session=${token}` };
}

function createChannel(
  fetchFn: ReturnType<typeof createDemoFetchWithStore>,
  who: Person,
  name: string,
  idempotencyKey: string | null
): Promise<Response> {
  return fetchFn('/v1/conversations', {
    method: 'POST',
    headers: {
      cookie: who.cookie,
      'content-type': 'application/json',
      ...(idempotencyKey !== null ? { 'idempotency-key': idempotencyKey } : {}),
    },
    body: JSON.stringify({ kind: 'channel', name, memberIds: [] }),
  });
}

describe('demo group create with Idempotency-Key (W3-32)', () => {
  it('a repeated key from the same creator returns the first channel and creates nothing new', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat'], browserSession: false });
    const orgId = await store.contractFixtures().createOrg();
    const alice = await createAuthedUser(store, orgId);

    const first = await createChannel(fetchFn, alice, 'Quarterly planning', 'retry-key-1');
    expect(first.status).toBe(201);
    const firstConv = (await first.json()) as { id: string };

    // Another body under the same key is a conflict and creates nothing.
    const other = await createChannel(fetchFn, alice, 'Something else', 'retry-key-1');
    expect(other.status).toBe(409);
    expect(((await other.json()) as { error: { code: string } }).error.code).toBe('conflict');

    // The same body replays the first channel.
    const again = await createChannel(fetchFn, alice, 'Quarterly planning', 'retry-key-1');
    expect(again.status).toBe(201);
    const repeat = (await again.json()) as { id: string; name: string };
    expect(repeat.id).toBe(firstConv.id);
    expect(repeat.name).toBe('Quarterly planning');

    const named = [...store.chat.conversations.values()].filter((c) => c.name === 'Quarterly planning');
    expect(named.map((c) => c.id)).toEqual([firstConv.id]);
    expect([...store.chat.conversations.values()].some((c) => c.name === 'Something else')).toBe(false);
  });

  it('a different creator, a different key, or no key makes another channel', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat'], browserSession: false });
    const orgId = await store.contractFixtures().createOrg();
    const alice = await createAuthedUser(store, orgId);
    const bob = await createAuthedUser(store, orgId);

    const ids = new Set<string>();
    for (const [who, key] of [
      [alice, 'shared-key-2'],
      [bob, 'shared-key-2'],
      [alice, 'other-key-3'],
      [alice, null],
      [alice, null],
    ] as const) {
      const res = await createChannel(fetchFn, who, 'Design review', key);
      expect(res.status).toBe(201);
      ids.add(((await res.json()) as { id: string }).id);
    }
    expect(ids.size).toBe(5);
  });

  it('a malformed Idempotency-Key is a 400 field error and creates no channel', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat'], browserSession: false });
    const orgId = await store.contractFixtures().createOrg();
    const alice = await createAuthedUser(store, orgId);

    for (const bad of ['bad key!', 'x'.repeat(129), 'sys.reserved']) {
      const res = await createChannel(fetchFn, alice, 'Ops', bad);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { errors: Array<{ field: string }> } };
      expect(body.error.errors.map((e) => e.field)).toContain('Idempotency-Key');
    }
    expect([...store.chat.conversations.values()].some((c) => c.name === 'Ops')).toBe(false);
  });
});

function createChannelWithMembers(
  fetchFn: ReturnType<typeof createDemoFetchWithStore>,
  who: Person,
  name: string,
  idempotencyKey: string,
  memberIds: string[]
): Promise<Response> {
  return fetchFn('/v1/conversations', {
    method: 'POST',
    headers: {
      cookie: who.cookie,
      'content-type': 'application/json',
      'idempotency-key': idempotencyKey,
    },
    body: JSON.stringify({ kind: 'channel', name, memberIds }),
  });
}

function errorCode(body: unknown): string {
  return (body as { error: { code: string } }).error.code;
}

describe('demo group create replay after the creator is gone (W3-32)', () => {
  it('a replay after the creator left is 404 and creates no channel', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat'], browserSession: false });
    const orgId = await store.contractFixtures().createOrg();
    const alice = await createAuthedUser(store, orgId);
    const bob = await createAuthedUser(store, orgId);

    const first = await createChannelWithMembers(fetchFn, alice, 'Leave replay', 'leave-key-1', [bob.userId]);
    expect(first.status).toBe(201);
    const conv = (await first.json()) as { id: string };

    const left = await fetchFn(`/v1/conversations/${conv.id}/leave`, {
      method: 'POST',
      headers: { cookie: alice.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ transferTo: bob.userId }),
    });
    expect(left.status).toBe(204);

    const replay = await createChannelWithMembers(fetchFn, alice, 'Leave replay', 'leave-key-1', [bob.userId]);
    expect(replay.status).toBe(404);
    expect(errorCode(await replay.json())).toBe('not_found');
    expect([...store.chat.conversations.values()].filter((c) => c.name === 'Leave replay')).toHaveLength(1);
  });

  it('a replay after the channel was dissolved is 404 and creates no channel', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat'], browserSession: false });
    const orgId = await store.contractFixtures().createOrg();
    const alice = await createAuthedUser(store, orgId);

    const first = await createChannel(fetchFn, alice, 'Dissolve replay', 'dissolve-key-1');
    expect(first.status).toBe(201);
    const conv = (await first.json()) as { id: string };

    const dissolved = await fetchFn(`/v1/conversations/${conv.id}/dissolve`, {
      method: 'POST',
      headers: { cookie: alice.cookie },
    });
    expect(dissolved.status).toBe(204);

    const replay = await createChannel(fetchFn, alice, 'Dissolve replay', 'dissolve-key-1');
    expect(replay.status).toBe(404);
    expect(errorCode(await replay.json())).toBe('not_found');
    expect([...store.chat.conversations.values()].filter((c) => c.name === 'Dissolve replay')).toHaveLength(1);
  });

  it('a replay whose first channel is missing from the store is 404 and keeps the key on that channel', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat'], browserSession: false });
    const orgId = await store.contractFixtures().createOrg();
    const alice = await createAuthedUser(store, orgId);

    const first = await createChannel(fetchFn, alice, 'Gone channel', 'gone-key-1');
    expect(first.status).toBe(201);
    const conv = (await first.json()) as { id: string };
    store.chat.conversations.delete(conv.id);

    const replay = await createChannel(fetchFn, alice, 'Gone channel', 'gone-key-1');
    expect(replay.status).toBe(404);
    expect(errorCode(await replay.json())).toBe('not_found');
    expect([...store.chat.conversations.values()].some((c) => c.name === 'Gone channel')).toBe(false);
    expect(store.chat.getChannelByRequestKey(orgId, alice.userId, 'gone-key-1')?.conversationId).toBe(conv.id);
  });
});

describe('demo group create member id forms (W3-32)', () => {
  it('a member sent in upper case or 32-hex form replays the first channel', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat'], browserSession: false });
    const orgId = await store.contractFixtures().createOrg();
    const alice = await createAuthedUser(store, orgId);
    const bob = await createAuthedUser(store, orgId);

    const first = await createChannelWithMembers(fetchFn, alice, 'Id forms', 'forms-key-1', [bob.userId]);
    expect(first.status).toBe(201);
    const conv = (await first.json()) as { id: string };

    const upper = await createChannelWithMembers(fetchFn, alice, 'Id forms', 'forms-key-1', [bob.userId.toUpperCase()]);
    expect(upper.status).toBe(201);
    expect(((await upper.json()) as { id: string }).id).toBe(conv.id);

    const hex = await createChannelWithMembers(fetchFn, alice, 'Id forms', 'forms-key-1', [
      bob.userId.replace(/-/g, ''),
    ]);
    expect(hex.status).toBe(201);
    expect(((await hex.json()) as { id: string }).id).toBe(conv.id);
    expect([...store.chat.conversations.values()].filter((c) => c.name === 'Id forms')).toHaveLength(1);
  });
});
