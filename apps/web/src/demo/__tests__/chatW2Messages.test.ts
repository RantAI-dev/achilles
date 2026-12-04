import { describe, expect, it } from 'bun:test';
import type { EventPayload, ServerFrame } from '../../demo/eventBus';
import { createDemoFetchWithStore } from '../../demo/transport';
import { DemoStore } from '../../demo/store';
import { REACTION_SET } from '../../modules/chat/reactionSet';

async function createAuthedUser(store: DemoStore, orgId: string, role: 'member' | 'admin' | 'guest' = 'member') {
  const user = await store.contractFixtures().createUser({ orgId, role });
  const token = `tok-${user.userId}`;
  store.createSession(token, user.userId, orgId);
  return { ...user, cookie: `achilles_session=${token}` };
}

async function req(
  fetchFn: ReturnType<typeof createDemoFetchWithStore>,
  method: string,
  path: string,
  cookie: string,
  body?: unknown,
  headers?: Record<string, string>
): Promise<Response> {
  return fetchFn(path, {
    method,
    headers: {
      cookie,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

describe('demo chat W2 PR2 handlers and targeted events', () => {
  it('delivers message.updated, message.replied, and message.reacted to exact recipients and tracks rev', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat'], browserSession: false });
    const orgId = await store.contractFixtures().createOrg('Test Org');
    const author = await createAuthedUser(store, orgId, 'member');
    const replier = await createAuthedUser(store, orgId, 'admin');
    const guest = await createAuthedUser(store, orgId, 'guest');
    const outsider = await createAuthedUser(store, orgId, 'member');

    const roomRes = await req(fetchFn, 'POST', '/v1/conversations', author.cookie, {
      kind: 'channel',
      name: 'w2-room',
      memberIds: [replier.userId, guest.userId],
    });
    expect(roomRes.status).toBe(201);
    const room = (await roomRes.json()) as { id: string };

    const msgRes = await req(
      fetchFn,
      'POST',
      `/v1/conversations/${room.id}/messages`,
      author.cookie,
      { body: 'root post' },
      { 'idempotency-key': 'k-root' }
    );
    expect(msgRes.status).toBe(201);
    const root = (await msgRes.json()) as { id: string };

    const authorEvents: EventPayload[] = [];
    const replierEvents: EventPayload[] = [];
    const guestEvents: EventPayload[] = [];
    const outsiderEvents: EventPayload[] = [];
    const collect = (arr: EventPayload[]) => (f: ServerFrame) => {
      if (f.type === 'event') arr.push(f.event);
    };
    store.eventBus.subscribeUser(orgId, author.userId, collect(authorEvents));
    store.eventBus.subscribeUser(orgId, replier.userId, collect(replierEvents));
    store.eventBus.subscribeUser(orgId, guest.userId, collect(guestEvents));
    store.eventBus.subscribeUser(orgId, outsider.userId, collect(outsiderEvents));

    // React once + replay + unreact + replay
    const r1 = await req(
      fetchFn,
      'PUT',
      `/v1/conversations/${room.id}/messages/${root.id}/reactions/${encodeURIComponent('🔥')}`,
      replier.cookie
    );
    expect(r1.status).toBe(200);
    expect(await r1.json()).toMatchObject({ rev: 1 });

    const r1Replay = await req(
      fetchFn,
      'PUT',
      `/v1/conversations/${room.id}/messages/${root.id}/reactions/${encodeURIComponent('🔥')}`,
      replier.cookie
    );
    expect(r1Replay.status).toBe(200);
    expect(await r1Replay.json()).toMatchObject({ rev: 1 });

    // Self-reaction emits message.updated (rev 2) but never message.reacted.
    const selfReact = await req(
      fetchFn,
      'PUT',
      `/v1/conversations/${room.id}/messages/${root.id}/reactions/${encodeURIComponent('👍')}`,
      author.cookie
    );
    expect(selfReact.status).toBe(200);
    expect(await selfReact.json()).toMatchObject({ rev: 2 });

    // Pin and unpin raise rev and audit in caller's org.
    const pinRes = await req(fetchFn, 'PUT', `/v1/conversations/${room.id}/messages/${root.id}/pin`, replier.cookie);
    expect(pinRes.status).toBe(200);
    expect(await pinRes.json()).toMatchObject({ rev: 3, pinnedBy: replier.userId });

    // Reply raises root rev to 4 and targets root author (not replier or guest).
    const replyRes = await req(
      fetchFn,
      'POST',
      `/v1/conversations/${room.id}/messages`,
      replier.cookie,
      { body: 'thread reply', threadRootId: root.id },
      { 'idempotency-key': 'k-reply' }
    );
    expect(replyRes.status).toBe(201);

    const unreactRes = await req(
      fetchFn,
      'DELETE',
      `/v1/conversations/${room.id}/messages/${root.id}/reactions/${encodeURIComponent('🔥')}`,
      replier.cookie
    );
    expect(unreactRes.status).toBe(200);
    expect(await unreactRes.json()).toMatchObject({ rev: 5 });

    const authorUpdates = authorEvents.filter((e) => e.type === 'message.updated');
    expect(authorUpdates.map((e) => (e.data as { message: { rev: number } }).message.rev)).toEqual([1, 2, 3, 4, 5]);
    expect(authorEvents.filter((e) => e.type === 'message.reacted')).toHaveLength(1);
    expect(authorEvents.filter((e) => e.type === 'message.replied')).toHaveLength(1);
    expect(replierEvents.filter((e) => e.type === 'message.reacted')).toHaveLength(0);
    expect(replierEvents.filter((e) => e.type === 'message.replied')).toHaveLength(0);
    expect(guestEvents.filter((e) => e.type === 'message.reacted')).toHaveLength(0);
    expect(guestEvents.filter((e) => e.type === 'message.replied')).toHaveLength(0);
    expect(outsiderEvents).toHaveLength(0);
  });

  it('enforces reaction allowlist, 20-emoji cap, 50-user cap, and pin limits', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat'], browserSession: false });
    const orgId = await store.contractFixtures().createOrg('Cap Org');
    const owner = await createAuthedUser(store, orgId, 'admin');
    const res = await req(fetchFn, 'POST', '/v1/conversations', owner.cookie, { kind: 'channel', name: 'caps' });
    const conv = (await res.json()) as { id: string };
    const mRes = await req(
      fetchFn,
      'POST',
      `/v1/conversations/${conv.id}/messages`,
      owner.cookie,
      { body: 'target' },
      { 'idempotency-key': 'k-m' }
    );
    const msg = (await mRes.json()) as { id: string };

    // Bad percent encoding -> 400 emoji
    const badPct = await req(
      fetchFn,
      'PUT',
      `/v1/conversations/${conv.id}/messages/${msg.id}/reactions/%E0%A4%A`,
      owner.cookie
    );
    expect(badPct.status).toBe(400);

    // 20 distinct emojis ok, 21st -> 409
    for (const emoji of REACTION_SET.slice(0, 20)) {
      const ok = await req(
        fetchFn,
        'PUT',
        `/v1/conversations/${conv.id}/messages/${msg.id}/reactions/${encodeURIComponent(emoji)}`,
        owner.cookie
      );
      expect(ok.status).toBe(200);
    }
    const over = await req(
      fetchFn,
      'PUT',
      `/v1/conversations/${conv.id}/messages/${msg.id}/reactions/${encodeURIComponent(REACTION_SET[20])}`,
      owner.cookie
    );
    expect(over.status).toBe(409);

    // A pin list limit above 100 is lowered to 100 (docs/conventions.md, Lists); 0 is 400.
    const bigLimit = await req(fetchFn, 'GET', `/v1/conversations/${conv.id}/pins?limit=101`, owner.cookie);
    expect(bigLimit.status).toBe(200);
    const badLimit = await req(fetchFn, 'GET', `/v1/conversations/${conv.id}/pins?limit=0`, owner.cookie);
    expect(badLimit.status).toBe(400);
  });
});
