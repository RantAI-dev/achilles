import { describe, expect, it } from 'bun:test';
import { DemoStore } from '../store';
import { renderConversation } from '../chatStore';
import { buildSystemMessageBody } from '../chatSystemMessages';
import { onDemoMessageCreated } from '../chatNotificationSource';
import { createDemoFetchWithStore } from '../transport';

async function createDmViaApi(
  store: DemoStore,
  fetchFn: ReturnType<typeof createDemoFetchWithStore>,
  orgId: string,
  aliceId: string,
  bobId: string
) {
  store.createSession('tok-alice', aliceId, orgId);
  const res = await fetchFn('/v1/conversations', {
    method: 'POST',
    headers: {
      cookie: 'achilles_session=tok-alice',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ kind: 'dm', userId: bobId }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { id: string };
  const conv = store.chat.conversations.get(body.id);
  expect(conv).toBeDefined();
  return conv!;
}

describe('demo calls parity', () => {
  it('renderConversation includes activeCall: null', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store);
    const orgId = await store.contractFixtures().createOrg();
    const alice = await store.contractFixtures().createUser({ orgId, role: 'member' });
    const bob = await store.contractFixtures().createUser({ orgId, role: 'member' });
    const conv = await createDmViaApi(store, fetchFn, orgId, alice.userId, bob.userId);
    const rendered = renderConversation(store, conv, orgId, alice.userId);
    expect(rendered).not.toBeNull();
    expect(rendered?.activeCall).toBeNull();
  });

  it('buildSystemMessageBody formats call_missed and call_ended like the server', async () => {
    const store = new DemoStore();
    const orgId = await store.contractFixtures().createOrg();
    const alice = await store.contractFixtures().createUser({ orgId, role: 'member' });
    store.users.get(alice.userId)!.displayName = 'Alice Ng';

    expect(
      buildSystemMessageBody(store, 'call_missed', alice.userId, [], { mediaKind: 'audio' })
    ).toBe('Missed audio call from Alice Ng.');
    expect(
      buildSystemMessageBody(store, 'call_missed', alice.userId, [], { mediaKind: 'video' })
    ).toBe('Missed video call from Alice Ng.');
    expect(
      buildSystemMessageBody(store, 'call_ended', alice.userId, [], {
        mediaKind: 'audio',
        durationSeconds: 0,
      })
    ).toBe('Audio call ended (0:00).');
    expect(
      buildSystemMessageBody(store, 'call_ended', alice.userId, [], {
        mediaKind: 'video',
        durationSeconds: 125,
      })
    ).toBe('Video call ended (2:05).');
    expect(
      buildSystemMessageBody(store, 'call_ended', alice.userId, [], {
        mediaKind: 'audio',
        durationSeconds: 3661,
      })
    ).toBe('Audio call ended (1:01:01).');
  });

  it('onDemoMessageCreated skips system messages in DMs', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store);
    const orgId = await store.contractFixtures().createOrg();
    const alice = await store.contractFixtures().createUser({ orgId, role: 'member' });
    const bob = await store.contractFixtures().createUser({ orgId, role: 'member' });
    store.createSession('tok-bob', bob.userId, orgId);
    const conv = await createDmViaApi(store, fetchFn, orgId, alice.userId, bob.userId);

    onDemoMessageCreated(store, conv, {
      id: crypto.randomUUID(),
      conversationId: conv.id,
      seq: 1,
      threadSeq: 1,
      senderId: alice.userId,
      kind: 'system',
      body: 'Missed audio call from Alice.',
      attachments: [],
      createdAt: store.nowIso(),
      card: null,
      system: { type: 'call_missed', actorId: alice.userId, userIds: [], mediaKind: 'audio' },
    });

    const res = await fetchFn('/v1/notifications', {
      method: 'GET',
      headers: { cookie: 'achilles_session=tok-bob' },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: unknown[] };
    expect(body.data).toEqual([]);
  });
});
