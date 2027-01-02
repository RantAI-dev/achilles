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

  async function personWithRole(role: string): Promise<Person> {
    const { userId } = await fixtures.createUser({ orgId: await orgId(), role });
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

  return { store, person, personWithRole, call, listen, framesOf, makeAsset, makeSpace };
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

  it('a guest is not framed for a company Space file', async () => {
    const { person, personWithRole, call, listen, framesOf, makeAsset, makeSpace } = setup();
    const owner = await person();
    const guest = await personWithRole('guest');
    const member = await person();
    const spaceId = makeSpace(owner, [], 'company');
    const assetId = await makeAsset(owner, spaceId);
    const guestFrames = listen(guest);
    const memberFrames = listen(member);

    const res = await call(owner, 'POST', `/v1/workspace/assets/${assetId}/trash`);
    expect(res.status).toBe(200);
    // A guest reads a company Space only through explicit guest tuples, never its
    // visibility: framing them would name a file that answers 404 to them.
    expect(framesOf(guestFrames, 'asset.trashed')).toEqual([]);
    expect(framesOf(memberFrames, 'asset.trashed')).toEqual([
      { type: 'asset.trashed', data: { assetId, broad: true } },
    ]);
  });

  it('an org admin outside the team is framed for a team Space trash', async () => {
    const { store, person, personWithRole, call, listen, framesOf, makeAsset, makeSpace } = setup();
    const owner = await person();
    const admin = await personWithRole('admin');
    const teammate = await person();
    const teamId = randomUuid();
    const now = store.nowIso();
    store.teams.set(teamId, {
      id: teamId,
      orgId: owner.orgId,
      handle: 'crew',
      name: 'Crew',
      description: '',
      leadId: owner.userId,
      autoSpace: false,
      defaultSpaceId: null,
      createdAt: now,
      updatedAt: now,
    });
    store.teamMembers.push({
      id: randomUuid(),
      orgId: owner.orgId,
      teamId,
      userId: teammate.userId,
      addedAt: now,
    });
    const spaceId = makeSpace(owner, []);
    const space = store.workspace.spaces.get(spaceId);
    if (!space) throw new Error('space missing');
    space.visibility = 'team';
    space.teamId = teamId;
    const assetId = await makeAsset(owner, spaceId);
    const adminFrames = listen(admin);
    const teammateFrames = listen(teammate);

    const res = await call(owner, 'POST', `/v1/workspace/assets/${assetId}/trash`);
    expect(res.status).toBe(200);
    // Org admins read a team Space without membership, as the access check decides.
    expect(framesOf(adminFrames, 'asset.trashed')).toEqual([
      { type: 'asset.trashed', data: { assetId, broad: true } },
    ]);
    expect(framesOf(teammateFrames, 'asset.trashed')).toEqual([
      { type: 'asset.trashed', data: { assetId, broad: true } },
    ]);
  });

  it('a share link viewer is told when the file is trashed', async () => {
    const { store, person, call, listen, framesOf, makeAsset } = setup();
    const owner = await person();
    const linkViewer = await person();
    const assetId = await makeAsset(owner);
    const linkRes = await call(owner, 'POST', `/v1/workspace/assets/${assetId}/share-links`, {
      role: 'viewer',
      audience: 'members',
    });
    expect(linkRes.status).toBe(201);
    const linkId = ((await linkRes.json()) as { id: string }).id;
    const now = store.nowIso();
    store.workspace.shareLinkUses.push({
      orgId: owner.orgId,
      linkId,
      userId: linkViewer.userId,
      firstUsedAt: now,
      lastUsedAt: now,
    });
    const viewerFrames = listen(linkViewer);
    const ownerFrames = listen(owner);

    const res = await call(owner, 'POST', `/v1/workspace/assets/${assetId}/trash`);
    expect(res.status).toBe(200);
    expect(framesOf(viewerFrames, 'share_link.revoked')).toEqual([
      {
        type: 'share_link.revoked',
        data: { shareLinkId: linkId, assetId, reason: 'asset_trashed' },
      },
    ]);
    expect(framesOf(ownerFrames, 'share_link.revoked')).toEqual([]);
  });

  it('remove-all frames the person once per removed grant, as single removal does', async () => {
    const { store, person, call, listen, framesOf, makeAsset, makeSpace } = setup();
    const owner = await person();
    const member = await person();
    const stranger = await person();
    const spaceId = makeSpace(owner, [member.userId]);
    const firstId = await makeAsset(owner, spaceId);
    const secondId = await makeAsset(owner, spaceId);
    for (const [seq, assetId] of [
      [1, firstId],
      [2, secondId],
    ] as const) {
      store.workspace.grants.push({
        id: randomUuid(),
        orgId: owner.orgId,
        assetId,
        subjectType: 'user',
        subjectId: member.userId,
        role: 'viewer',
        grantedBy: owner.userId,
        createdAt: store.nowIso(),
        seq,
      });
    }
    const memberFrames = listen(member);
    const strangerFrames = listen(stranger);

    const res = await call(
      owner,
      'POST',
      `/v1/workspace/spaces/${spaceId}/members/${member.userId}/remaining-direct-grants/remove-all`,
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { removedCount: number }).removedCount).toBe(2);
    const framed = framesOf(memberFrames, 'permission.revoked').map((frame) => frame.data.assetId);
    expect([...framed].sort()).toEqual([firstId, secondId].sort());
    expect(framesOf(strangerFrames, 'permission.revoked')).toEqual([]);
    expect(store.workspace.grants.filter((g) => g.subjectId === member.userId)).toEqual([]);
  });

  it('a Space manager lowered to member frames that person with the space id, and a raise frames nobody', async () => {
    const { store, person, call, listen, framesOf, makeSpace } = setup();
    const owner = await person();
    const member = await person();
    const spaceId = makeSpace(owner, [member.userId]);
    const memberFrames = listen(member);

    // Raising a member to manager gives access; nobody is framed.
    const raised = await call(owner, 'PUT', `/v1/workspace/spaces/${spaceId}/members/${member.userId}`, {
      role: 'manager',
    });
    expect(raised.status).toBe(200);
    expect(framesOf(memberFrames, 'permission.revoked')).toEqual([]);

    // Lowering the manager back to member takes the manager tuples away, as the server's
    // tuple diff does: the person is framed with the Space id.
    const lowered = await call(owner, 'PUT', `/v1/workspace/spaces/${spaceId}/members/${member.userId}`, {
      role: 'member',
    });
    expect(lowered.status).toBe(200);
    expect(framesOf(memberFrames, 'permission.revoked')).toEqual([
      { type: 'permission.revoked', data: { spaceId } },
    ]);
    const row = store.workspace.spaceMembers.find(
      (m) => m.spaceId === spaceId && m.userId === member.userId
    );
    expect(row?.role).toBe('member');
  });

  it('a grant lowered by PATCH frames its person with the asset id, and a raise frames nobody', async () => {
    const { store, person, call, listen, framesOf, makeAsset } = setup();
    const owner = await person();
    const member = await person();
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

    const raised = await call(owner, 'PATCH', `/v1/workspace/assets/${assetId}/grants/${grantId}`, {
      role: 'editor',
    });
    expect(raised.status).toBe(200);
    expect(framesOf(memberFrames, 'permission.revoked')).toEqual([]);

    const lowered = await call(owner, 'PATCH', `/v1/workspace/assets/${assetId}/grants/${grantId}`, {
      role: 'viewer',
    });
    expect(lowered.status).toBe(200);
    expect(framesOf(memberFrames, 'permission.revoked')).toEqual([
      { type: 'permission.revoked', data: { assetId } },
    ]);
  });

  it('a grant lowered by sharing again frames its person with the asset id', async () => {
    const { store, person, call, listen, framesOf, makeAsset } = setup();
    const owner = await person();
    const member = await person();
    const assetId = await makeAsset(owner);
    const email = store.users.get(member.userId)?.email;
    if (!email) throw new Error('member email missing');
    const memberFrames = listen(member);

    const created = await call(owner, 'POST', `/v1/workspace/assets/${assetId}/grants`, {
      email,
      role: 'editor',
      notify: false,
    });
    expect(created.status).toBe(201);
    expect(framesOf(memberFrames, 'permission.revoked')).toEqual([]);

    const relowered = await call(owner, 'POST', `/v1/workspace/assets/${assetId}/grants`, {
      email,
      role: 'commenter',
      notify: false,
    });
    // Re-sharing an existing subject answers 200 with the same grant.
    expect(relowered.status).toBe(200);
    expect(framesOf(memberFrames, 'permission.revoked')).toEqual([
      { type: 'permission.revoked', data: { assetId } },
    ]);
  });

  function makeTeam(
    store: InstanceType<typeof DemoStore>,
    owner: Person,
    memberIds: string[]
  ): string {
    const teamId = randomUuid();
    const now = store.nowIso();
    store.teams.set(teamId, {
      id: teamId,
      orgId: owner.orgId,
      handle: 'crew',
      name: 'Crew',
      description: '',
      leadId: owner.userId,
      autoSpace: false,
      defaultSpaceId: null,
      createdAt: now,
      updatedAt: now,
    });
    for (const userId of memberIds) {
      store.teamMembers.push({ id: randomUuid(), orgId: owner.orgId, teamId, userId, addedAt: now });
    }
    return teamId;
  }

  function makeTeamWithLead(
    store: InstanceType<typeof DemoStore>,
    owner: Person,
    leadId: string,
    memberIds: string[]
  ): string {
    const teamId = randomUuid();
    const now = store.nowIso();
    store.teams.set(teamId, {
      id: teamId, orgId: owner.orgId, handle: `t-${teamId.slice(0, 8)}`, name: 'Crew',
      description: '', leadId, autoSpace: false, defaultSpaceId: null, createdAt: now, updatedAt: now,
    });
    for (const userId of memberIds) store.teamMembers.push({ id: randomUuid(), orgId: owner.orgId, teamId, userId, addedAt: now });
    return teamId;
  }

  it('a removed team member frames that person with a bare hint, and nobody else', async () => {
    const { store, person, call, listen, framesOf } = setup();
    const owner = await person();
    const member = await person();
    const stranger = await person();
    const membership = store.memberships.find((m) => m.userId === owner.userId);
    if (membership) membership.role = 'owner';
    const teamId = makeTeam(store, owner, [member.userId]);
    const memberFrames = listen(member);
    const strangerFrames = listen(stranger);

    const res = await call(owner, 'DELETE', `/v1/teams/${teamId}/members/${member.userId}`);
    expect(res.status).toBe(204);
    // A team change names no asset or Space: the bare hint asks the web to re-read its lists.
    expect(framesOf(memberFrames, 'permission.revoked')).toEqual([
      { type: 'permission.revoked', data: {} },
    ]);
    expect(framesOf(strangerFrames, 'permission.revoked')).toEqual([]);
  });

  it('a deleted team frames each former member with a bare hint', async () => {
    const { store, person, call, listen, framesOf } = setup();
    const owner = await person();
    const member = await person();
    const membership = store.memberships.find((m) => m.userId === owner.userId);
    if (membership) membership.role = 'owner';
    const teamId = makeTeam(store, owner, [member.userId]);
    const memberFrames = listen(member);

    const res = await call(owner, 'DELETE', `/v1/teams/${teamId}`);
    expect(res.status).toBe(204);
    expect(framesOf(memberFrames, 'permission.revoked')).toEqual([
      { type: 'permission.revoked', data: {} },
    ]);
  });

  it('lowering defaultAccess from edit to view frames every demoted member, not its manager', async () => {
    const { store, person, call, listen, framesOf, makeSpace } = setup();
    const owner = await person();
    const member = await person();
    const other = await person();
    const spaceId = makeSpace(owner, [], 'company');
    const space = store.workspace.spaces.get(spaceId);
    if (!space) throw new Error('space missing');
    space.defaultAccess = 'edit';
    const memberFrames = listen(member);
    const otherFrames = listen(other);
    const ownerFrames = listen(owner);

    const res = await call(owner, 'PATCH', `/v1/workspace/spaces/${spaceId}`, { defaultAccess: 'view' });
    expect(res.status).toBe(200);
    // Implicit company members lose editor; the manager keeps it through the manager role.
    expect(framesOf(memberFrames, 'permission.revoked')).toEqual([
      { type: 'permission.revoked', data: { spaceId, broad: true } },
    ]);
    expect(framesOf(otherFrames, 'permission.revoked')).toEqual([
      { type: 'permission.revoked', data: { spaceId, broad: true } },
    ]);
    expect(framesOf(ownerFrames, 'permission.revoked')).toEqual([]);
  });

  it('moving a Space to a team frames people removed and people whose role drops', async () => {
    const { store, person, call, listen, framesOf, makeSpace } = setup();
    const owner = await person();
    const oldLead = await person();
    const aOnly = await person();
    const both = await person();
    const bossB = await person();
    const membership = store.memberships.find((m) => m.userId === owner.userId);
    if (membership) membership.role = 'owner';
    const teamA = makeTeamWithLead(store, owner, oldLead.userId, [oldLead.userId, aOnly.userId, both.userId]);
    const teamB = makeTeamWithLead(store, owner, bossB.userId, [bossB.userId, oldLead.userId, both.userId]);
    const spaceId = makeSpace(owner, []);
    const space = store.workspace.spaces.get(spaceId);
    if (!space) throw new Error('space missing');
    space.visibility = 'team';
    space.teamId = teamA;
    const leadFrames = listen(oldLead);
    const aOnlyFrames = listen(aOnly);
    const bothFrames = listen(both);

    const res = await call(owner, 'PATCH', `/v1/workspace/spaces/${spaceId}`, { teamId: teamB });
    expect(res.status).toBe(200);
    // The old lead drops manager -> viewer though still a member of the new team; aOnly loses
    // access outright; both stays a viewer of the new team and is not framed.
    expect(framesOf(leadFrames, 'permission.revoked')).toEqual([
      { type: 'permission.revoked', data: { spaceId, broad: true } },
    ]);
    expect(framesOf(aOnlyFrames, 'permission.revoked')).toEqual([
      { type: 'permission.revoked', data: { spaceId, broad: true } },
    ]);
    expect(framesOf(bothFrames, 'permission.revoked')).toEqual([]);
  });

  it('replacing a team lead frames the former lead where their Space role drops', async () => {
    const { store, person, call, listen, framesOf, makeSpace } = setup();
    const owner = await person();
    const oldLead = await person();
    const newLead = await person();
    const membership = store.memberships.find((m) => m.userId === owner.userId);
    if (membership) membership.role = 'owner';
    const teamId = makeTeamWithLead(store, owner, oldLead.userId, [oldLead.userId, newLead.userId]);
    const spaceId = makeSpace(owner, []);
    const keptId = makeSpace(owner, []);
    for (const id of [spaceId, keptId]) {
      const space = store.workspace.spaces.get(id);
      if (!space) throw new Error('space missing');
      space.visibility = 'team';
      space.teamId = teamId;
    }
    // An explicit manager row keeps the former lead a manager of the second Space.
    store.workspace.spaceMembers.push({ orgId: owner.orgId, spaceId: keptId, userId: oldLead.userId, role: 'manager', orgAdmin: false });
    const leadFrames = listen(oldLead);
    const newLeadFrames = listen(newLead);

    const res = await call(owner, 'PATCH', `/v1/teams/${teamId}`, { leadId: newLead.userId });
    expect(res.status).toBe(200);
    expect(framesOf(leadFrames, 'permission.revoked')).toEqual([
      { type: 'permission.revoked', data: { spaceId } },
    ]);
    expect(framesOf(newLeadFrames, 'permission.revoked')).toEqual([]);
  });
});
