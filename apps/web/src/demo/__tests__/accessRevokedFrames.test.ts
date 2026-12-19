// The demo door of the revocation frames: deleting a grant, removing a Space member, and
// trashing an asset each publish the same hint the server sends (`permission.revoked` or
// `asset.trashed`, ids only), to exactly the people who lost access.
import { describe, expect, it } from 'bun:test';
import { randomUuid } from '../../lib/randomUuid';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

interface Person {
  userId: string;
  orgId: string;
  cookie: string;
}

interface Received {
  type: string;
  data: Record<string, unknown>;
}

function setup() {
  const store = new DemoStore();
  const demoFetch = createDemoFetchWithStore(store);
  const fixtures = store.contractFixtures();
  let orgIdPromise: Promise<string> | null = null;
  const orgId = () => (orgIdPromise ??= fixtures.createOrg('Demo Org'));

  async function person(): Promise<Person> {
    const { userId } = await fixtures.createUser({ orgId: await orgId() });
    const token = `session-${userId}`;
    store.createSession(token, userId, await orgId());
    return { userId, orgId: await orgId(), cookie: `achilles_session=${token}` };
  }

  function call(who: Person, method: string, path: string, body?: unknown): Promise<Response> {
    return demoFetch(path, {
      method,
      headers: { cookie: who.cookie, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  function listen(who: Person): Received[] {
    const received: Received[] = [];
    store.eventBus.subscribeUser(who.orgId, who.userId, (frame) => {
      if (frame.type === 'event') {
        received.push({
          type: frame.event.type,
          data: frame.event.data as Record<string, unknown>,
        });
      }
    });
    return received;
  }

  const framesOf = (received: Received[], type: string) =>
    received.filter((r) => r.type === type);

  async function makeAsset(owner: Person, spaceId?: string): Promise<string> {
    const res = await call(owner, 'POST', '/v1/workspace/assets', {
      kind: 'doc',
      title: 'Roadmap',
      ...(spaceId ? { spaceId } : {}),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  function makeSpace(owner: Person, memberIds: string[], visibility: 'private' | 'company' = 'private'): string {
    const spaceId = randomUuid();
    const now = store.nowIso();
    store.workspace.spaces.set(spaceId, {
      id: spaceId,
      orgId: owner.orgId,
      name: 'Platform',
      description: '',
      visibility,
      defaultAccess: 'view',
      teamId: null,
      icon: 'users',
      createdAt: now,
      updatedAt: now,
    });
    store.workspace.spaceMembers.push({
      orgId: owner.orgId,
      spaceId,
      userId: owner.userId,
      role: 'manager',
      orgAdmin: false,
    });
    for (const userId of memberIds) {
      store.workspace.spaceMembers.push({
        orgId: owner.orgId,
        spaceId,
        userId,
        role: 'member',
        orgAdmin: false,
      });
    }
    return spaceId;
  }

  return { store, person, call, listen, framesOf, makeAsset, makeSpace };
}

describe('demo revocation frames', () => {
  it('a deleted grant frames its person with the asset id, and nobody else', async () => {
    const { store, person, call, listen, framesOf, makeAsset } = setup();
    const owner = await person();
    const member = await person();
    const stranger = await person();
    const assetId = await makeAsset(owner);
    const grantId = randomUuid();
    store.workspace.grants.push({
      id: grantId,
      orgId: owner.orgId,
      assetId,
      subjectType: 'user',
      subjectId: member.userId,
      role: 'viewer',
      grantedBy: owner.userId,
      createdAt: store.nowIso(),
      seq: 1,
    });
    const memberFrames = listen(member);
    const strangerFrames = listen(stranger);

    const res = await call(owner, 'DELETE', `/v1/workspace/assets/${assetId}/grants/${grantId}`);
    expect(res.status).toBe(204);
    expect(framesOf(memberFrames, 'permission.revoked')).toEqual([
      { type: 'permission.revoked', data: { assetId } },
    ]);
    expect(framesOf(strangerFrames, 'permission.revoked')).toEqual([]);
  });

  it('a removed Space member frames that person with the space id', async () => {
    const { person, call, listen, framesOf, makeSpace } = setup();
    const owner = await person();
    const member = await person();
    const spaceId = makeSpace(owner, [member.userId]);
    const memberFrames = listen(member);

    const res = await call(
      owner,
      'DELETE',
      `/v1/workspace/spaces/${spaceId}/members/${member.userId}`
    );
    expect(res.status).toBe(204);
    expect(framesOf(memberFrames, 'permission.revoked')).toEqual([
      { type: 'permission.revoked', data: { spaceId } },
    ]);
  });

  it('a trashed asset frames everyone with access and nobody else', async () => {
    const { store, person, call, listen, framesOf, makeAsset, makeSpace } = setup();
    const owner = await person();
    const member = await person();
    const stranger = await person();
    const spaceId = makeSpace(owner, [member.userId]);
    const assetId = await makeAsset(owner, spaceId);
    const ownerFrames = listen(owner);
    const memberFrames = listen(member);
    const strangerFrames = listen(stranger);
    void store;

    const res = await call(owner, 'POST', `/v1/workspace/assets/${assetId}/trash`);
    expect(res.status).toBe(200);
    expect(framesOf(ownerFrames, 'asset.trashed')).toEqual([
      { type: 'asset.trashed', data: { assetId, broad: true } },
    ]);
    expect(framesOf(memberFrames, 'asset.trashed')).toEqual([
      { type: 'asset.trashed', data: { assetId, broad: true } },
    ]);
    expect(framesOf(strangerFrames, 'asset.trashed')).toEqual([]);
  });

  it('an implicit company Space viewer is framed on trash', async () => {
    const { person, call, listen, framesOf, makeAsset, makeSpace } = setup();
    const owner = await person();
    const member = await person();
    // No member row: company Spaces reach every org member implicitly.
    const spaceId = makeSpace(owner, [], 'company');
    const assetId = await makeAsset(owner, spaceId);
    const memberFrames = listen(member);

    const res = await call(owner, 'POST', `/v1/workspace/assets/${assetId}/trash`);
    expect(res.status).toBe(200);
    expect(framesOf(memberFrames, 'asset.trashed')).toEqual([
      { type: 'asset.trashed', data: { assetId, broad: true } },
    ]);
  });

  it('a visibility change frames the people who lose implicit access', async () => {
    const { store, person, call, listen, framesOf, makeSpace } = setup();
    const owner = await person();
    const member = await person();
    // Only an org owner/admin may move a Space into private.
    const membership = store.memberships.find((m) => m.userId === owner.userId);
    if (membership) membership.role = 'owner';
    const spaceId = makeSpace(owner, [], 'company');
    const memberFrames = listen(member);
    const ownerFrames = listen(owner);

    const res = await call(owner, 'PATCH', `/v1/workspace/spaces/${spaceId}`, {
      visibility: 'private',
    });
    expect(res.status).toBe(200);
    // Only the member loses implicit access here, so the frame is not broad.
    expect(framesOf(memberFrames, 'permission.revoked')).toEqual([
      { type: 'permission.revoked', data: { spaceId } },
    ]);
    expect(framesOf(ownerFrames, 'permission.revoked')).toEqual([]);
  });
});
