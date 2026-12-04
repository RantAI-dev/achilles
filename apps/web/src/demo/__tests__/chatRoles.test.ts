import { describe, expect, it } from 'bun:test';
import { handOverOwnedChannels } from '../../demo/handlers/chatRoles';
import { DemoStore } from '../../demo/store';
import { createDemoFetchWithStore } from '../../demo/transport';

async function signedIn(store: DemoStore, orgId: string) {
  const user = await store.contractFixtures().createUser({ orgId, role: 'member' });
  const token = `tok-${user.userId}`;
  store.createSession(token, user.userId, orgId);
  return { ...user, cookie: `achilles_session=${token}` };
}

describe('demo group roles', () => {
  it('deactivating a membership in one org keeps the user the owner of channels in another org', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat'], browserSession: false });
    const orgA = await store.contractFixtures().createOrg('Org A');
    const orgB = await store.contractFixtures().createOrg('Org B');
    const owner = await signedIn(store, orgA);
    const peer = await signedIn(store, orgA);
    await store.contractFixtures().addMembership(orgB, owner.userId, 'member');

    const created = await fetchFn('/v1/conversations', {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'channel', name: 'a-room', memberIds: [peer.userId] }),
    });
    expect(created.status).toBe(201);
    const room = (await created.json()) as { id: string };

    handOverOwnedChannels(store, orgB, owner.userId);

    const res = await fetchFn(`/v1/conversations/${room.id}/members`, { headers: { cookie: peer.cookie } });
    const page = (await res.json()) as { data: { userId: string; role: string }[] };
    const roles = Object.fromEntries(page.data.map((m) => [m.userId, m.role]));
    expect(roles).toEqual({ [owner.userId]: 'owner', [peer.userId]: 'member' });
  });
});
