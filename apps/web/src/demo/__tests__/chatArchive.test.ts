import { describe, expect, it } from 'bun:test';
import { archiveWhenRosterEmpty, hasEligibleMember } from '../handlers/chatArchive';
import type { ConversationRecord } from '../chatStore';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

async function signedIn(store: DemoStore, orgId: string, role: 'member' | 'guest' = 'member') {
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
});
