import { describe, expect, it } from 'bun:test';
import type { EventPayload, ServerFrame } from '../../demo/eventBus';
import { DemoStore } from '../../demo/store';
import { createDemoFetchWithStore } from '../../demo/transport';

async function createAuthedUser(store: DemoStore, orgId: string) {
  const user = await store.contractFixtures().createUser({ orgId, role: 'member' });
  const token = `tok-${user.userId}`;
  store.createSession(token, user.userId, orgId);
  return { ...user, cookie: `achilles_session=${token}` };
}

type Fetch = ReturnType<typeof createDemoFetchWithStore>;

function req(fetchFn: Fetch, method: string, path: string, cookie: string, body?: unknown, headers?: Record<string, string>) {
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

let keySeq = 0;
function send(fetchFn: Fetch, convId: string, cookie: string, body: string, threadRootId?: string) {
  keySeq += 1;
  return req(
    fetchFn,
    'POST',
    `/v1/conversations/${convId}/messages`,
    cookie,
    threadRootId ? { body, threadRootId } : { body },
    { 'Idempotency-Key': `hv-${keySeq}` }
  );
}

async function setup() {
  const store = new DemoStore();
  const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat'], browserSession: false });
  const orgId = await store.contractFixtures().createOrg('History Org');
  const owner = await createAuthedUser(store, orgId);
  const early = await createAuthedUser(store, orgId);
  const late = await createAuthedUser(store, orgId);
  const created = await req(fetchFn, 'POST', '/v1/conversations', owner.cookie, {
    kind: 'channel',
    name: 'history-room',
    memberIds: [early.userId],
  });
  const room = (await created.json()) as { id: string };
  return { store, fetchFn, orgId, owner, early, late, roomId: room.id };
}

async function setHistory(fetchFn: Fetch, roomId: string, cookie: string, value: boolean) {
  return req(fetchFn, 'PATCH', `/v1/conversations/${roomId}/settings`, cookie, {
    historyVisibleToNewMembers: value,
  });
}

describe('demo chat history visibility: settings route', () => {
  it('checks id, body, role, kind and archive in order, and answers an unchanged value without a write', async () => {
    const { store, fetchFn, owner, early, roomId } = await setup();

    expect((await req(fetchFn, 'PATCH', '/v1/conversations/not-a-uuid/settings', owner.cookie, { historyVisibleToNewMembers: false })).status).toBe(400);
    expect((await req(fetchFn, 'PATCH', `/v1/conversations/${roomId}/settings`, owner.cookie, {})).status).toBe(400);
    expect((await req(fetchFn, 'PATCH', `/v1/conversations/${roomId}/settings`, owner.cookie, { historyVisibleToNewMembers: 'no' })).status).toBe(400);
    expect(
      (await req(fetchFn, 'PATCH', `/v1/conversations/${roomId}/settings`, owner.cookie, { historyVisibleToNewMembers: false, extra: 1 })).status
    ).toBe(400);
    expect((await req(fetchFn, 'PATCH', `/v1/conversations/00000000-0000-0000-0000-000000000000/settings`, owner.cookie, { historyVisibleToNewMembers: false })).status).toBe(404);
    expect((await setHistory(fetchFn, roomId, early.cookie, false)).status).toBe(403);

    const dm = await req(fetchFn, 'POST', '/v1/conversations', owner.cookie, { kind: 'dm', userId: early.userId });
    const dmId = ((await dm.json()) as { id: string }).id;
    expect((await setHistory(fetchFn, dmId, owner.cookie, false)).status).toBe(409);

    const auditBefore = store.auditLogs.length;
    const off = await setHistory(fetchFn, roomId, owner.cookie, false);
    expect(off.status).toBe(200);
    expect(((await off.json()) as { historyVisibleToNewMembers: boolean }).historyVisibleToNewMembers).toBe(false);
    expect(store.auditLogs.length).toBe(auditBefore + 1);
    expect(store.auditLogs.at(-1)?.metadata).toEqual({ conversationId: roomId, from: true, to: false });

    const again = await setHistory(fetchFn, roomId, owner.cookie, false);
    expect(again.status).toBe(200);
    expect(store.auditLogs.length).toBe(auditBefore + 1);
  });

  it('refuses the setting while the group is archived, even when the value would not change', async () => {
    const { fetchFn, owner, roomId } = await setup();
    const archived = await req(fetchFn, 'POST', `/v1/conversations/${roomId}/archive`, owner.cookie);
    expect(archived.status).toBe(204);
    const res = await setHistory(fetchFn, roomId, owner.cookie, true);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('conversation_archived');
  });
});

describe('demo chat history visibility: joins and reads', () => {
  it('cuts a newcomer at the counter and hides older messages and replies on every read path', async () => {
    const { store, fetchFn, owner, early, late, roomId } = await setup();
    const root = (await (await send(fetchFn, roomId, owner.cookie, 'old root')).json()) as { id: string };
    await send(fetchFn, roomId, early.cookie, 'old reply', root.id);
    expect((await setHistory(fetchFn, roomId, owner.cookie, false)).status).toBe(200);

    const added = await req(fetchFn, 'POST', `/v1/conversations/${roomId}/members`, owner.cookie, { userIds: [late.userId] });
    expect(added.status).toBe(200);
    const row = store.chat.conversations.get(roomId)!.members.find((m) => m.userId === late.userId)!;
    expect(row.hiddenThroughSeq).toBe(2);
    expect(row.lastReadSeq).toBe(2);

    const seen = (await (await req(fetchFn, 'GET', `/v1/conversations/${roomId}`, late.cookie)).json()) as {
      hiddenThroughSeq: number | null;
      unreadCount: number;
      lastMessage: null | { seq: number };
    };
    expect(seen.hiddenThroughSeq).toBe(2);
    expect(seen.unreadCount).toBe(0);
    expect(seen.lastMessage).toBeNull();

    const list = (await (await req(fetchFn, 'GET', `/v1/conversations/${roomId}/messages`, late.cookie)).json()) as { data: unknown[] };
    expect(list.data).toEqual([]);
    expect((await req(fetchFn, 'GET', `/v1/conversations/${roomId}/messages/${root.id}`, late.cookie)).status).toBe(404);
    expect((await req(fetchFn, 'GET', `/v1/conversations/${roomId}/messages/${root.id}/replies`, late.cookie)).status).toBe(404);
    expect((await req(fetchFn, 'PUT', `/v1/conversations/${roomId}/messages/${root.id}/reactions/${encodeURIComponent('👍')}`, late.cookie)).status).toBe(404);
    expect((await send(fetchFn, roomId, late.cookie, 'reply to hidden', root.id)).status).toBe(400);

    const fresh = await send(fetchFn, roomId, owner.cookie, 'new message');
    expect(fresh.status).toBe(201);
    const after = (await (await req(fetchFn, 'GET', `/v1/conversations/${roomId}/messages`, late.cookie)).json()) as {
      data: Array<{ body: string }>;
    };
    expect(after.data.map((m) => m.body)).toEqual(['new message']);
    const owned = (await (await req(fetchFn, 'GET', `/v1/conversations/${roomId}/messages`, owner.cookie)).json()) as { data: unknown[] };
    expect(owned.data.length).toBe(3);
  });

  it('shows full history to everyone once the setting is turned back on', async () => {
    const { store, fetchFn, owner, late, roomId } = await setup();
    await send(fetchFn, roomId, owner.cookie, 'before');
    await setHistory(fetchFn, roomId, owner.cookie, false);
    await req(fetchFn, 'POST', `/v1/conversations/${roomId}/members`, owner.cookie, { userIds: [late.userId] });
    expect(store.chat.conversations.get(roomId)!.members.find((m) => m.userId === late.userId)!.hiddenThroughSeq).toBe(1);

    expect((await setHistory(fetchFn, roomId, owner.cookie, true)).status).toBe(200);
    const row = store.chat.conversations.get(roomId)!.members.find((m) => m.userId === late.userId)!;
    expect(row.hiddenThroughSeq).toBe(0);
    const list = (await (await req(fetchFn, 'GET', `/v1/conversations/${roomId}/messages`, late.cookie)).json()) as { data: unknown[] };
    expect(list.data.length).toBe(1);
  });

  it('sends no message event about a hidden message to the cut row', async () => {
    const { store, fetchFn, orgId, owner, early, late, roomId } = await setup();
    const root = (await (await send(fetchFn, roomId, owner.cookie, 'root')).json()) as { id: string };
    await setHistory(fetchFn, roomId, owner.cookie, false);
    await req(fetchFn, 'POST', `/v1/conversations/${roomId}/members`, owner.cookie, { userIds: [late.userId] });

    const lateEvents: EventPayload[] = [];
    store.eventBus.subscribeUser(orgId, late.userId, (f: ServerFrame) => {
      if (f.type === 'event') lateEvents.push(f.event);
    });
    await send(fetchFn, roomId, early.cookie, 'hidden reply', root.id);
    expect(lateEvents.filter((e) => e.type.startsWith('message.'))).toEqual([]);

    await send(fetchFn, roomId, early.cookie, 'visible');
    const types = lateEvents.map((e) => e.type);
    expect(types).toContain('message.created');
  });

  it('writes no thread-reply notification for a reply the rejoined replier cannot see', async () => {
    const { store, fetchFn, owner, early, late, roomId } = await setup();
    await req(fetchFn, 'POST', `/v1/conversations/${roomId}/members`, owner.cookie, { userIds: [late.userId] });
    const root = (await (await send(fetchFn, roomId, owner.cookie, 'root')).json()) as { id: string };
    await send(fetchFn, roomId, early.cookie, 'early reply', root.id);
    await send(fetchFn, roomId, late.cookie, 'late reply', root.id);
    await setHistory(fetchFn, roomId, owner.cookie, false);
    expect((await req(fetchFn, 'POST', `/v1/conversations/${roomId}/leave`, early.cookie)).status).toBe(204);
    await req(fetchFn, 'POST', `/v1/conversations/${roomId}/members`, owner.cookie, { userIds: [early.userId] });

    expect((await send(fetchFn, roomId, owner.cookie, 'hidden reply', root.id)).status).toBe(201);
    const replyRows = (userId: string) =>
      store.notifications.rows.filter((r) => r.recipientId === userId && r.kind === 'chat_thread_reply');
    // Early's row is from late's reply before the leave; the hidden reply must not bump it.
    expect(replyRows(early.userId).map((r) => [r.count, r.groupSeq])).toEqual([[1, 3]]);
    expect(replyRows(late.userId).map((r) => r.groupSeq)).toEqual([4]);
  });
});
