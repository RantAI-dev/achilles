import { describe, expect, it } from 'bun:test';
import { archiveWhenRosterEmpty, hasEligibleMember } from '../handlers/chatArchive';
import type { ConversationRecord } from '../chatStore';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

async function signedIn(
  store: DemoStore,
  orgId: string,
  role: 'member' | 'guest' | 'admin' = 'member'
) {
  const user = await store.contractFixtures().createUser({ orgId, role });
  const token = `tok-${user.userId}`;
  store.createSession(token, user.userId, orgId);
  return { ...user, cookie: `achilles_session=${token}` };
}

/** A channel made by `creator` with `invitees` on the roster. Returns the record the store holds. */
async function makeChannel(
  store: DemoStore,
  fetchFn: ReturnType<typeof createDemoFetchWithStore>,
  creator: { cookie: string },
  invitees: string[]
): Promise<{ id: string; record: ConversationRecord }> {
  const res = await fetchFn('/v1/conversations', {
    method: 'POST',
    headers: { cookie: creator.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'channel', name: 'room', memberIds: invitees }),
  });
  const body = (await res.json()) as { id: string };
  const record = store.chat.conversations.get(body.id);
  if (!record) throw new Error('channel not stored');
  return { id: body.id, record };
}

describe('demo archive rules', () => {
  it('a channel whose roster has only guests has no eligible member, so it is orphaned', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat'], browserSession: false });
    const orgId = await store.contractFixtures().createOrg();
    const owner = await signedIn(store, orgId);
    const guest = await signedIn(store, orgId, 'guest');
    const room = await makeChannel(store, fetchFn, owner, [guest.userId]);

    expect(hasEligibleMember(store, room.record)).toBe(true);
    await store.contractFixtures().setMembership(orgId, owner.userId, { deactivated: true });
    expect(hasEligibleMember(store, room.record)).toBe(false);
    await store.contractFixtures().setMembership(orgId, owner.userId, { deactivated: false });
    expect(hasEligibleMember(store, room.record)).toBe(true);
  });

  it('a deactivated account is not eligible, and reactivating it makes the channel eligible again', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat'], browserSession: false });
    const orgId = await store.contractFixtures().createOrg();
    const lead = await signedIn(store, orgId);
    const second = await signedIn(store, orgId);
    const room = await makeChannel(store, fetchFn, lead, [second.userId]);

    await store.contractFixtures().setMembership(orgId, lead.userId, { deactivated: true });
    await store.contractFixtures().setMembership(orgId, second.userId, { deactivated: true });
    expect(hasEligibleMember(store, room.record)).toBe(false);

    await store.contractFixtures().setMembership(orgId, second.userId, { deactivated: false });
    expect(hasEligibleMember(store, room.record)).toBe(true);
  });

  it('the last member out archives the channel as the system, and keeps a hand-archived group as it was', () => {
    const store = new DemoStore();
    const orgId = 'org-under-test';
    const conv = {
      id: 'conv-under-test',
      orgId,
      kind: 'channel',
      members: [],
      archivedAt: null,
      archivedBy: null,
      updatedAt: '2026-12-01T00:00:00.000Z',
    } as unknown as ConversationRecord;
    store.chat.conversations.set(conv.id, conv);

    archiveWhenRosterEmpty(store, conv);
    expect(conv.archivedAt).not.toBeNull();
    expect(conv.archivedBy).toBeNull();
    expect(store.auditLogs.map((row) => row.action)).toEqual(['conversation.archived']);

    // A second call on an archived group changes nothing and writes no second audit.
    archiveWhenRosterEmpty(store, conv);
    expect(store.auditLogs).toHaveLength(1);

    const handArchived = { ...conv, id: 'conv-hand', archivedAt: '2026-12-02T00:00:00.000Z', archivedBy: 'user-x' } as ConversationRecord;
    archiveWhenRosterEmpty(store, handArchived);
    expect(handArchived.archivedBy).toBe('user-x');
  });
  it('an org admin of another org who is a plain member of the channel is refused, as on the server', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat'], browserSession: false });
    const orgA = await store.contractFixtures().createOrg();
    const orgB = await store.contractFixtures().createOrg();
    const owner = await signedIn(store, orgA);
    const room = await makeChannel(store, fetchFn, owner, []);
    const otherOrgAdmin = await signedIn(store, orgB, 'admin');
    // Channel rosters are org-local in the demo, so this roster row is seeded directly.
    room.record.members.push({
      orgId: orgB,
      userId: otherOrgAdmin.userId,
      lastReadSeq: 0,
      joinedOrder: 99,
      role: 'member',
    });

    const res = await fetchFn(`/v1/conversations/${room.id}/archive`, {
      method: 'POST',
      headers: { cookie: otherOrgAdmin.cookie },
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('permission_denied');
    expect(room.record.archivedAt).toBeNull();
  });

  it('a reaction and a pin on a system message in an archived group answer conversation_archived', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat'], browserSession: false });
    const orgId = await store.contractFixtures().createOrg();
    const owner = await signedIn(store, orgId);
    const member = await signedIn(store, orgId);
    const room = await makeChannel(store, fetchFn, owner, [member.userId]);
    const systemId = crypto.randomUUID();
    const messages = store.chat.messagesByConversation.get(room.id) ?? [];
    messages.push({
      id: systemId,
      conversationId: room.id,
      seq: 1,
      threadSeq: 1,
      senderId: owner.userId,
      kind: 'system',
      body: 'Owner added Member',
      attachments: [],
      createdAt: store.nowIso(),
    });
    store.chat.messagesByConversation.set(room.id, messages);

    const archived = await fetchFn(`/v1/conversations/${room.id}/archive`, {
      method: 'POST',
      headers: { cookie: owner.cookie },
    });
    expect(archived.status).toBe(204);

    const react = await fetchFn(
      `/v1/conversations/${room.id}/messages/${systemId}/reactions/${encodeURIComponent('👍')}`,
      { method: 'PUT', headers: { cookie: member.cookie } }
    );
    expect(react.status).toBe(409);
    expect(((await react.json()) as { error: { code: string } }).error.code).toBe('conversation_archived');

    const pin = await fetchFn(`/v1/conversations/${room.id}/messages/${systemId}/pin`, {
      method: 'PUT',
      headers: { cookie: member.cookie },
    });
    expect(pin.status).toBe(409);
    expect(((await pin.json()) as { error: { code: string } }).error.code).toBe('conversation_archived');
  });
});
