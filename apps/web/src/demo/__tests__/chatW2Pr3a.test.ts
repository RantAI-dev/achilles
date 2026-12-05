import { describe, expect, it } from 'bun:test';
import { createDemoFetchWithStore } from '../transport';
import { DemoStore } from '../store';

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

describe('demo chat W2 PR3a system message rules and defaults', () => {
  it('seeds no system messages and enforces reaction, pin, reply, and buzz rules on system messages', async () => {
    const store = new DemoStore();
    for (const messages of store.chat.messagesByConversation.values()) {
      expect(messages.every((m) => m.kind === 'text')).toBe(true);
    }

    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat'], browserSession: false });
    const orgId = await store.contractFixtures().createOrg('System Test Org');
    const actor = await createAuthedUser(store, orgId, 'member');
    const other = await createAuthedUser(store, orgId, 'admin');

    const roomRes = await req(fetchFn, 'POST', '/v1/conversations', actor.cookie, {
      kind: 'channel',
      name: 'sys-rules',
      memberIds: [other.userId],
    });
    expect(roomRes.status).toBe(201);
    const room = (await roomRes.json()) as { id: string };

    const conv = store.chat.conversations.get(room.id)!;
    conv.lastSeq += 1;
    const now = store.nowIso();
    const sysId = crypto.randomUUID();
    store.chat.messagesByConversation.get(room.id)!.push({
      id: sysId,
      conversationId: room.id,
      seq: conv.lastSeq,
      threadSeq: conv.lastSeq,
      senderId: actor.userId,
      kind: 'system',
      body: 'Actor added Other',
      attachments: [],
      createdAt: now,
      card: null,
      system: null,
    });
    store.chat.extras.initMessage(sysId, null);
    conv.lastMessageAt = now;
    conv.lastMessageOrder = store.chat.nextOrder();

    const getConvRes = await req(fetchFn, 'GET', `/v1/conversations/${room.id}`, actor.cookie);
    expect(getConvRes.status).toBe(200);
    const convJson = (await getConvRes.json()) as { lastMessage: { kind: string } };
    expect(convJson.lastMessage.kind).toBe('system');

    // Reacting or pinning a system message is 409 conflict.
    const reactRes = await req(
      fetchFn,
      'PUT',
      `/v1/conversations/${room.id}/messages/${sysId}/reactions/${encodeURIComponent('👍')}`,
      actor.cookie
    );
    expect(reactRes.status).toBe(409);

    const pinRes = await req(
      fetchFn,
      'PUT',
      `/v1/conversations/${room.id}/messages/${sysId}/pin`,
      actor.cookie
    );
    expect(pinRes.status).toBe(409);

    // Replying to a system message is 400 on /threadRootId.
    const replyRes = await req(
      fetchFn,
      'POST',
      `/v1/conversations/${room.id}/messages`,
      actor.cookie,
      { body: 'reply to system', threadRootId: sysId },
      { 'idempotency-key': 'k-reply-sys' }
    );
    expect(replyRes.status).toBe(400);
    const replyErr = (await replyRes.json()) as { error: { errors: { field: string }[] } };
    expect(replyErr.error.errors.map((e) => e.field)).toContain('/threadRootId');

    // Buzzing a system message is 409 for the actor and 403 for everyone else.
    const actorBuzz = await req(
      fetchFn,
      'POST',
      `/v1/conversations/${room.id}/messages/${sysId}/buzzes`,
      actor.cookie,
      { recipientIds: [other.userId] },
      { 'idempotency-key': 'k-buzz-sys-actor' }
    );
    expect(actorBuzz.status).toBe(409);

    const otherBuzz = await req(
      fetchFn,
      'POST',
      `/v1/conversations/${room.id}/messages/${sysId}/buzzes`,
      other.cookie,
      { recipientIds: [actor.userId] },
      { 'idempotency-key': 'k-buzz-sys-other' }
    );
    expect(otherBuzz.status).toBe(403);
  });
});
