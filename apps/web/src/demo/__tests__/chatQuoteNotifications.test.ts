import { describe, expect, it } from 'bun:test';
import type { EventPayload, ServerFrame } from '../eventBus';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

type Fetch = ReturnType<typeof createDemoFetchWithStore>;

async function authedUser(store: DemoStore, orgId: string) {
  const user = await store.contractFixtures().createUser({ orgId, role: 'member' });
  const token = `tok-${user.userId}`;
  store.createSession(token, user.userId, orgId);
  return { ...user, cookie: `achilles_session=${token}` };
}

function setup() {
  const store = new DemoStore();
  const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat'], browserSession: false });
  return { store, fetchFn, orgPromise: store.contractFixtures().createOrg('Quote Notify Org') };
}

let keySeq = 0;
async function call(fetchFn: Fetch, method: string, path: string, cookie: string, body?: unknown, key?: string) {
  const headers: Record<string, string> = { cookie };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (key !== undefined) headers['Idempotency-Key'] = key;
  return fetchFn(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function post(fetchFn: Fetch, convId: string, cookie: string, body: Record<string, unknown>): Promise<{ id: string }> {
  keySeq += 1;
  const res = await call(fetchFn, 'POST', `/v1/conversations/${convId}/messages`, cookie, body, `qn-${keySeq}`);
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string };
}

async function kindsFor(fetchFn: Fetch, cookie: string, targetId: string): Promise<string[]> {
  const res = await call(fetchFn, 'GET', '/v1/notifications?limit=100', cookie);
  const body = (await res.json()) as { data: Array<{ kind: string; target: { id: string } | null }> };
  return body.data.filter((n) => n.target?.id === targetId).map((n) => n.kind);
}

describe('demo chat_quote_reply', () => {
  it('notifies the quoted author once in a channel, with the quoting message as the target', async () => {
    const { fetchFn, store, orgPromise } = setup();
    const orgId = await orgPromise;
    const author = await authedUser(store, orgId);
    const sender = await authedUser(store, orgId);
    const created = (await (
      await call(fetchFn, 'POST', '/v1/conversations', sender.cookie, {
        kind: 'channel',
        name: 'quote-notify',
        memberIds: [author.userId],
      })
    ).json()) as { id: string };
    const original = await post(fetchFn, created.id, author.cookie, { body: 'question' });
    const reply = await post(fetchFn, created.id, sender.cookie, { body: 'answer', replyToMessageId: original.id });

    expect(await kindsFor(fetchFn, author.cookie, reply.id)).toEqual(['chat_quote_reply']);
    expect(await kindsFor(fetchFn, sender.cookie, reply.id)).toEqual([]);
    const res = await call(fetchFn, 'GET', '/v1/notifications?limit=100', author.cookie);
    const row = ((await res.json()) as { data: Array<{ kind: string; preview: string; target: unknown; actorId: string }> }).data.find(
      (n) => n.kind === 'chat_quote_reply'
    );
    expect(row).toMatchObject({ preview: 'answer', actorId: sender.userId, target: { type: 'message', id: reply.id } });
  });

  it('gives a mentioned author one chat_mention, not a quote row as well', async () => {
    const { fetchFn, store, orgPromise } = setup();
    const orgId = await orgPromise;
    const author = await authedUser(store, orgId);
    const sender = await authedUser(store, orgId);
    const created = (await (
      await call(fetchFn, 'POST', '/v1/conversations', sender.cookie, {
        kind: 'channel',
        name: 'quote-mention',
        memberIds: [author.userId],
      })
    ).json()) as { id: string };
    const original = await post(fetchFn, created.id, author.cookie, { body: 'question' });
    const reply = await post(fetchFn, created.id, sender.cookie, {
      body: '@author answer',
      replyToMessageId: original.id,
      mentionUserIds: [author.userId],
    });

    expect(await kindsFor(fetchFn, author.cookie, reply.id)).toEqual(['chat_mention']);
  });

  it('adds nothing for a quote in a dm: the dm row already notifies the other member', async () => {
    const { fetchFn, store, orgPromise } = setup();
    const orgId = await orgPromise;
    const other = await authedUser(store, orgId);
    const sender = await authedUser(store, orgId);
    const dm = (await (await call(fetchFn, 'POST', '/v1/conversations', sender.cookie, { kind: 'dm', userId: other.userId })).json()) as {
      id: string;
    };
    const original = await post(fetchFn, dm.id, other.cookie, { body: 'dm question' });
    const reply = await post(fetchFn, dm.id, sender.cookie, { body: 'dm answer', replyToMessageId: original.id });

    expect(await kindsFor(fetchFn, other.cookie, reply.id)).toEqual([]);
    const all = (await (await call(fetchFn, 'GET', '/v1/notifications?limit=100', other.cookie)).json()) as {
      data: Array<{ kind: string; preview: string }>;
    };
    expect(all.data.filter((n) => n.kind === 'chat_quote_reply')).toEqual([]);
    expect(all.data.some((n) => n.kind === 'chat_dm' && n.preview === 'dm answer')).toBe(true);
  });

  it('sends message.quoted to the quoted author like the server outbox row, also when the author is mentioned', async () => {
    const { fetchFn, store, orgPromise } = setup();
    const orgId = await orgPromise;
    const author = await authedUser(store, orgId);
    const sender = await authedUser(store, orgId);
    const created = (await (
      await call(fetchFn, 'POST', '/v1/conversations', sender.cookie, {
        kind: 'channel',
        name: 'quote-frame',
        memberIds: [author.userId],
      })
    ).json()) as { id: string };
    const original = await post(fetchFn, created.id, author.cookie, { body: 'question' });

    const authorEvents: EventPayload[] = [];
    const senderEvents: EventPayload[] = [];
    store.eventBus.subscribeUser(orgId, author.userId, (f: ServerFrame) => {
      if (f.type === 'event') authorEvents.push(f.event);
    });
    store.eventBus.subscribeUser(orgId, sender.userId, (f: ServerFrame) => {
      if (f.type === 'event') senderEvents.push(f.event);
    });
    const plain = await post(fetchFn, created.id, sender.cookie, { body: 'answer', replyToMessageId: original.id });
    const mentioned = await post(fetchFn, created.id, sender.cookie, {
      body: '@author answer',
      replyToMessageId: original.id,
      mentionUserIds: [author.userId],
    });

    const quoted = authorEvents.filter((e) => e.type === 'message.quoted').map((e) => e.data);
    expect(quoted).toEqual([
      {
        conversationId: created.id,
        messageId: plain.id,
        senderId: sender.userId,
        recipientId: author.userId,
        preview: 'answer',
        quotedMessageId: original.id,
      },
      {
        conversationId: created.id,
        messageId: mentioned.id,
        senderId: sender.userId,
        recipientId: author.userId,
        preview: '@author answer',
        quotedMessageId: original.id,
      },
    ]);
    expect(senderEvents.filter((e) => e.type === 'message.quoted')).toEqual([]);
  });
});
