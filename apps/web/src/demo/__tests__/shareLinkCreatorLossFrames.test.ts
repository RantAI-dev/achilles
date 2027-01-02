// The demo door of the creator-loss frames: when a share link's creator loses the right to
// share (grant removed, Space membership removed, deactivated), everyone who opened the file
// through that creator's live link gets the server's `permission.revoked` hint with the asset
// id only, exactly as the Rust handler frames them.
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

  async function person(role?: string): Promise<Person> {
    const { userId } = role
      ? await fixtures.createUser({ orgId: await orgId(), role })
      : await fixtures.createUser({ orgId: await orgId() });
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
      kind: 'base',
      title: 'Roadmap',
      ...(spaceId ? { spaceId } : {}),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  function makeSpace(owner: Person, visibility: 'private' | 'company'): string {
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
    return spaceId;
  }

  /** Adds `creator` to the Space as a manager: the standing that lets them share its files. */
  function spaceManager(spaceId: string, owner: Person, creator: Person): void {
    store.workspace.spaceMembers.push({
      orgId: owner.orgId,
      spaceId,
      userId: creator.userId,
      role: 'manager',
      orgAdmin: false,
    });
  }

  /** The creator shares `assetId` with a viewer link; the viewer opens it. */
  async function openedLink(creator: Person, viewer: Person, assetId: string): Promise<void> {
    const created = await call(creator, 'POST', `/v1/workspace/assets/${assetId}/share-links`, {
      role: 'viewer',
      audience: 'members',
    });
    expect(created.status).toBe(201);
    const { token } = (await created.json()) as { token: string };
    const opened = await call(viewer, 'POST', '/v1/workspace/share-links/open', { token });
    expect(opened.status).toBe(200);
  }

  return { store, person, call, listen, framesOf, makeAsset, makeSpace, spaceManager, openedLink };
}

describe('demo share-link creator-loss frames', () => {
  it('downgrading the creator in the Space frames the link opener with the asset id, and nobody else', async () => {
    const { person, call, listen, framesOf, makeAsset, makeSpace, spaceManager, openedLink } = setup();
    const owner = await person();
    const creator = await person();
    const viewer = await person();
    const stranger = await person();
    const spaceId = makeSpace(owner, 'private');
    spaceManager(spaceId, owner, creator);
    const assetId = await makeAsset(owner, spaceId);
    await openedLink(creator, viewer, assetId);
    const viewerFrames = listen(viewer);
    const creatorFrames = listen(creator);
    const strangerFrames = listen(stranger);

    const res = await call(owner, 'PUT', `/v1/workspace/spaces/${spaceId}/members/${creator.userId}`, {
      role: 'member',
    });
    expect(res.status).toBe(200);
    expect(framesOf(viewerFrames, 'permission.revoked')).toEqual([
      { type: 'permission.revoked', data: { assetId } },
    ]);
    expect(framesOf(creatorFrames, 'permission.revoked')).toEqual([
      { type: 'permission.revoked', data: { spaceId } },
    ]);
    expect(framesOf(strangerFrames, 'permission.revoked')).toEqual([]);
  });

  it('deactivating the creator frames the link opener with the asset id only', async () => {
    const { person, call, listen, framesOf, makeAsset, makeSpace, spaceManager, openedLink } = setup();
    const admin = await person('owner');
    const owner = await person();
    const creator = await person();
    const viewer = await person();
    const spaceId = makeSpace(owner, 'private');
    spaceManager(spaceId, owner, creator);
    const assetId = await makeAsset(owner, spaceId);
    await openedLink(creator, viewer, assetId);
    const viewerFrames = listen(viewer);

    const res = await call(admin, 'POST', `/v1/admin/users/${creator.userId}/deactivate`);
    expect(res.status).toBe(200);
    expect(framesOf(viewerFrames, 'permission.revoked')).toEqual([
      { type: 'permission.revoked', data: { assetId } },
    ]);
    // The next read refuses the link: the creator no longer qualifies.
    const links = await call(owner, 'GET', `/v1/workspace/assets/${assetId}/share-links`);
    expect(links.status).toBe(200);
    const body = (await links.json()) as { data: { status: string }[] };
    expect(body.data.map((link) => link.status)).toContain('creator_inactive');
  });

  it('removing the creator from the Space frames the link opener', async () => {
    const { store, person, call, listen, framesOf, makeAsset, openedLink } = setup();
    const owner = await person();
    const creator = await person();
    const viewer = await person();
    const spaceId = randomUuid();
    const now = store.nowIso();
    store.workspace.spaces.set(spaceId, {
      id: spaceId,
      orgId: owner.orgId,
      name: 'Platform',
      description: '',
      visibility: 'private',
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
    store.workspace.spaceMembers.push({
      orgId: owner.orgId,
      spaceId,
      userId: creator.userId,
      role: 'manager',
      orgAdmin: false,
    });
    const assetId = await makeAsset(owner, spaceId);
    await openedLink(creator, viewer, assetId);
    const viewerFrames = listen(viewer);
    const creatorFrames = listen(creator);

    const res = await call(owner, 'DELETE', `/v1/workspace/spaces/${spaceId}/members/${creator.userId}`);
    expect(res.status).toBe(204);
    expect(framesOf(viewerFrames, 'permission.revoked')).toEqual([
      { type: 'permission.revoked', data: { assetId } },
    ]);
    expect(framesOf(creatorFrames, 'permission.revoked')).toEqual([
      { type: 'permission.revoked', data: { spaceId } },
    ]);
  });

  it('a link opener of two assets gets one coalesced bare frame, not one per asset', async () => {
    const { person, call, listen, framesOf, makeAsset, makeSpace, spaceManager, openedLink } = setup();
    const admin = await person('owner');
    const owner = await person();
    const creator = await person();
    const viewer = await person();
    const spaceId = makeSpace(owner, 'private');
    spaceManager(spaceId, owner, creator);
    const first = await makeAsset(owner, spaceId);
    const second = await makeAsset(owner, spaceId);
    await openedLink(creator, viewer, first);
    await openedLink(creator, viewer, second);
    const viewerFrames = listen(viewer);

    const res = await call(admin, 'POST', `/v1/admin/users/${creator.userId}/deactivate`);
    expect(res.status).toBe(200);
    // One bare hint: a per-asset frame each would carry the same row's stamp on the server.
    expect(framesOf(viewerFrames, 'permission.revoked')).toEqual([
      { type: 'permission.revoked', data: {} },
    ]);
  });
});
