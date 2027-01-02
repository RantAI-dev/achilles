// The demo door carries the same team-delete Space conversion and recovery rules as the
// server: a deleted team's Spaces become private, the lead and direct managers keep
// access, the deleting admin is only the fallback, and locked Spaces can be recovered.
import { describe, expect, test } from 'bun:test';
import usersFixture from '../fixtures/users.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';
import { encodeWorkspaceCursor, listScope } from '../workspaceLists';

function userByEmail(email: string): string {
  return usersFixture.find((u) => u.email === email)!.id;
}

const ALEX = userByEmail('alex@rantai.test');
const MAYA = userByEmail('maya@rantai.test');
const DAVID = userByEmail('david@rantai.test');
const HANNAH = userByEmail('hannah@rantai.test');
const ORG = 'd4e46990-03ec-576f-bd57-a649023a8125';

type Fetch = ReturnType<typeof createDemoFetchWithStore>;

function demo(): { store: DemoStore; fetch: Fetch } {
  const store = new DemoStore();
  return { store, fetch: createDemoFetchWithStore(store, { browserSession: false }) };
}

async function login(fetch: Fetch, email: string): Promise<string> {
  const res = await fetch('/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'anything' }),
  });
  expect(res.status).toBe(200);
  const line = res.headers.getSetCookie().find((l) => l.startsWith('achilles_session='));
  return line!.split(';')[0];
}

async function call(fetch: Fetch, cookie: string, method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(path, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function createTeamSpace(fetch: Fetch, cookie: string, leadId: string, memberIds: string[]): Promise<{ team: string; space: string }> {
  const teamRes = await call(fetch, cookie, 'POST', '/v1/teams', {
    handle: `recovery-${Math.random().toString(36).slice(2, 10)}`,
    name: 'Recovery Team',
    leadId,
    memberIds,
  });
  expect(teamRes.status).toBe(201);
  const team = ((await teamRes.json()) as { id: string }).id;
  const spaceRes = await call(fetch, cookie, 'POST', '/v1/workspace/spaces', {
    name: 'Team Space',
    visibility: 'team',
    teamId: team,
  });
  expect(spaceRes.status).toBe(201);
  return { team, space: ((await spaceRes.json()) as { id: string }).id };
}

interface ReceivedFrame {
  type: string;
  data: Record<string, unknown>;
}

function listen(store: DemoStore, userId: string): ReceivedFrame[] {
  const received: ReceivedFrame[] = [];
  store.eventBus.subscribeUser(ORG, userId, (frame) => {
    if (frame.type === 'event') {
      received.push({ type: frame.event.type, data: frame.event.data as Record<string, unknown> });
    }
  });
  return received;
}

function deactivate(store: DemoStore, userId: string): void {
  const membership = store.memberships.find((m) => m.orgId === ORG && m.userId === userId);
  expect(membership).toBeDefined();
  membership!.deactivatedAt = '2026-01-01T00:00:00.000Z';
}

describe('deleting a team on the demo door', () => {
  test('makes its Spaces private, promotes the lead, and keeps direct managers', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const david = await login(fetch, 'david@rantai.test');
    const hannah = await login(fetch, 'hannah@rantai.test');
    const { team, space } = await createTeamSpace(fetch, alex, MAYA, [DAVID]);

    const setMember = await call(fetch, alex, 'PUT', `/v1/workspace/spaces/${space}/members/${HANNAH}`, {
      role: 'manager',
    });
    expect(setMember.status).toBe(200);

    expect((await call(fetch, alex, 'DELETE', `/v1/teams/${team}`)).status).toBe(204);

    const record = store.workspace.spaces.get(space)!;
    expect(record.visibility).toBe('private');
    expect(record.teamId).toBeNull();
    const audit = store.auditLogs.filter((r) => r.action === 'workspace.space_team_detached' && r.objectId === space).at(-1);
    expect(audit?.metadata).toEqual({
      teamId: team,
      fromVisibility: 'team',
      toVisibility: 'private',
      managerCount: 2,
    });

    const leadView = await call(fetch, maya, 'GET', `/v1/workspace/spaces/${space}`);
    expect(leadView.status).toBe(200);
    const leadBody = (await leadView.json()) as { visibility: string; access: { canManage: boolean } };
    expect(leadBody.visibility).toBe('private');
    expect(leadBody.access.canManage).toBe(true);

    const managerView = await call(fetch, hannah, 'GET', `/v1/workspace/spaces/${space}`);
    expect(managerView.status).toBe(200);

    expect((await call(fetch, david, 'GET', `/v1/workspace/spaces/${space}`)).status).toBe(404);
    expect((await call(fetch, alex, 'GET', `/v1/workspace/spaces/${space}`)).status).toBe(404);
  });

  test('falls back to the deleting admin when the lead is deactivated', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const { team, space } = await createTeamSpace(fetch, alex, MAYA, [DAVID]);
    deactivate(store, MAYA);

    expect((await call(fetch, alex, 'DELETE', `/v1/teams/${team}`)).status).toBe(204);

    const record = store.workspace.spaces.get(space)!;
    expect(record.visibility).toBe('private');
    expect(record.teamId).toBeNull();
    const rows = store.workspace.spaceMembers.filter((m) => m.spaceId === space);
    expect(rows).toContainEqual(expect.objectContaining({ userId: ALEX, role: 'manager' }));
    const audit = store.auditLogs.filter((r) => r.action === 'workspace.space_team_detached' && r.objectId === space).at(-1);
    expect(audit?.metadata).toMatchObject({ toVisibility: 'private', managerCount: 1 });

    const view = await call(fetch, alex, 'GET', `/v1/workspace/spaces/${space}`);
    expect(view.status).toBe(200);
    expect(((await view.json()) as { access: { canManage: boolean } }).access.canManage).toBe(true);
  });

  test('an invited lead does not suppress the deleting admin fallback', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const { team, space } = await createTeamSpace(fetch, alex, MAYA, [DAVID]);
    // Still invited: cannot sign in, so cannot act as the Space's manager either.
    store.users.get(MAYA)!.status = 'invited';

    expect((await call(fetch, alex, 'DELETE', `/v1/teams/${team}`)).status).toBe(204);

    const record = store.workspace.spaces.get(space)!;
    expect(record.visibility).toBe('private');
    const rows = store.workspace.spaceMembers.filter((m) => m.spaceId === space);
    expect(rows).toContainEqual(expect.objectContaining({ userId: ALEX, role: 'manager' }));
    expect(rows).not.toContainEqual(expect.objectContaining({ userId: MAYA, role: 'manager' }));
    const view = await call(fetch, alex, 'GET', `/v1/workspace/spaces/${space}`);
    expect(view.status).toBe(200);
  });

  test('team deletion frames a non-roster admin and an active share-link opener', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const chris = await login(fetch, 'chris@rantai.test');
    const hannah = await login(fetch, 'hannah@rantai.test');
    const { team, space } = await createTeamSpace(fetch, alex, MAYA, [DAVID]);
    const assetRes = await call(fetch, alex, 'POST', '/v1/workspace/assets', {
      kind: 'base',
      title: 'Shared plan',
      spaceId: space,
    });
    expect(assetRes.status).toBe(201);
    const assetId = ((await assetRes.json()) as { id: string }).id;

    // Chris (an org admin outside the team roster) shares the file; Hannah opens the link.
    const linkRes = await call(fetch, chris, 'POST', `/v1/workspace/assets/${assetId}/share-links`, {
      role: 'viewer',
      audience: 'members',
    });
    expect(linkRes.status).toBe(201);
    const link = (await linkRes.json()) as { id: string; token: string };
    const openRes = await call(fetch, hannah, 'POST', '/v1/workspace/share-links/open', { token: link.token });
    expect(openRes.status).toBe(200);

    const chrisFrames = listen(store, userByEmail('chris@rantai.test'));
    const hannahFrames = listen(store, HANNAH);

    expect((await call(fetch, alex, 'DELETE', `/v1/teams/${team}`)).status).toBe(204);

    expect(chrisFrames).toContainEqual({
      type: 'permission.revoked',
      data: expect.objectContaining({ spaceId: space }),
    });
    expect(hannahFrames).toContainEqual({
      type: 'share_link.revoked',
      data: { shareLinkId: link.id, assetId, reason: 'role_lowered' },
    });
  });

  test('deleting a team frames active openers of a team-member creator share link', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const david = await login(fetch, 'david@rantai.test');
    const hannah = await login(fetch, 'hannah@rantai.test');
    const { team, space } = await createTeamSpace(fetch, alex, MAYA, [DAVID]);
    const assetRes = await call(fetch, alex, 'POST', '/v1/workspace/assets', {
      kind: 'base',
      title: 'Team member shared plan',
      spaceId: space,
    });
    expect(assetRes.status).toBe(201);
    const assetId = ((await assetRes.json()) as { id: string }).id;

    // David (a non-admin team member) creates a share link; Hannah opens it.
    const linkRes = await call(fetch, david, 'POST', `/v1/workspace/assets/${assetId}/share-links`, {
      role: 'viewer',
      audience: 'members',
    });
    expect(linkRes.status).toBe(201);
    const link = (await linkRes.json()) as { id: string; token: string };
    const openRes = await call(fetch, hannah, 'POST', '/v1/workspace/share-links/open', { token: link.token });
    expect(openRes.status).toBe(200);

    const hannahFrames = listen(store, HANNAH);
    expect((await call(fetch, alex, 'DELETE', `/v1/teams/${team}`)).status).toBe(204);

    expect(hannahFrames).toContainEqual({
      type: 'share_link.revoked',
      data: { shareLinkId: link.id, assetId, reason: 'role_lowered' },
    });
  });
});

describe('recovering a locked Space on the demo door', () => {
  test('lists and repairs a legacy team Space, and refuses a healthy one with 409', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const { team, space } = await createTeamSpace(fetch, alex, MAYA, [DAVID]);
    const assetRes = await call(fetch, alex, 'POST', '/v1/workspace/assets', {
      kind: 'base',
      title: 'Kept file',
      spaceId: space,
    });
    expect(assetRes.status).toBe(201);

    // The old detach's locked shape: visibility team, no team, still named as a default.
    store.workspace.spaces.get(space)!.teamId = null;
    store.teams.get(team)!.defaultSpaceId = space;

    const deniedList = await call(fetch, maya, 'GET', '/v1/workspace/spaces/recovery');
    expect(deniedList.status).toBe(403);
    expect(((await deniedList.json()) as { error: { code: string } }).error.code).toBe('permission_denied');
    const deniedRecover = await call(fetch, maya, 'POST', `/v1/workspace/spaces/${space}/recover`);
    expect(deniedRecover.status).toBe(403);

    const list = await call(fetch, alex, 'GET', '/v1/workspace/spaces/recovery');
    expect(list.status).toBe(200);
    const page = (await list.json()) as {
      data: { id: string; legacyBroken: boolean; assetCount: number }[];
    };
    const candidate = page.data.find((c) => c.id === space);
    expect(candidate).toMatchObject({ legacyBroken: true, assetCount: 1 });

    const recovered = await call(fetch, alex, 'POST', `/v1/workspace/spaces/${space}/recover`);
    expect(recovered.status).toBe(200);
    const body = (await recovered.json()) as { visibility: string; teamId: string | null; access: { canManage: boolean } };
    expect(body.visibility).toBe('private');
    expect(body.teamId).toBeNull();
    expect(body.access.canManage).toBe(true);
    const audit = store.auditLogs.filter((r) => r.action === 'workspace.space_recovered' && r.objectId === space).at(-1);
    expect(audit?.metadata).toEqual({ fromVisibility: 'team', legacyBroken: true });
    // No team keeps the recovered Space as its default any more.
    expect(store.teams.get(team)!.defaultSpaceId).toBeNull();
    const edited = await call(fetch, alex, 'PATCH', `/v1/workspace/spaces/${space}`, { visibility: 'company' });
    expect(edited.status).toBe(200);

    const again = await call(fetch, alex, 'POST', `/v1/workspace/spaces/${space}/recover`);
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: { code: string } }).error.code).toBe('conflict');

    const after = await call(fetch, alex, 'GET', '/v1/workspace/spaces/recovery');
    const afterPage = (await after.json()) as { data: { id: string }[] };
    expect(afterPage.data.some((c) => c.id === space)).toBe(false);
  });

  test('lists an orphaned private Space and never a healthy one', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const healthyRes = await call(fetch, alex, 'POST', '/v1/workspace/spaces', {
      name: 'Healthy',
      visibility: 'private',
      managerIds: [MAYA],
    });
    expect(healthyRes.status).toBe(201);
    const healthy = ((await healthyRes.json()) as { id: string }).id;

    const orphanRes = await call(fetch, alex, 'POST', '/v1/workspace/spaces', {
      name: 'Orphaned',
      visibility: 'private',
      managerIds: [MAYA],
    });
    expect(orphanRes.status).toBe(201);
    const orphaned = ((await orphanRes.json()) as { id: string }).id;
    // The creator's own manager row goes, and the named manager is deactivated.
    store.workspace.spaceMembers = store.workspace.spaceMembers.filter(
      (m) => !(m.spaceId === orphaned && m.userId === ALEX)
    );
    deactivate(store, MAYA);

    const list = await call(fetch, alex, 'GET', '/v1/workspace/spaces/recovery');
    expect(list.status).toBe(200);
    const page = (await list.json()) as { data: { id: string; legacyBroken: boolean }[] };
    const ids = page.data.map((c) => c.id);
    expect(ids).toContain(orphaned);
    expect(ids).not.toContain(healthy);
    expect(page.data.find((c) => c.id === orphaned)?.legacyBroken).toBe(false);

    const refused = await call(fetch, alex, 'POST', `/v1/workspace/spaces/${healthy}/recover`);
    expect(refused.status).toBe(409);

    const recovered = await call(fetch, alex, 'POST', `/v1/workspace/spaces/${orphaned}/recover`);
    expect(recovered.status).toBe(200);
    const rows = store.workspace.spaceMembers.filter((m) => m.spaceId === orphaned);
    expect(rows).toContainEqual(expect.objectContaining({ userId: ALEX, role: 'manager' }));
  });

  test('an invited-only manager does not keep a private Space out of recovery', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const createRes = await call(fetch, alex, 'POST', '/v1/workspace/spaces', {
      name: 'Invited Only',
      visibility: 'private',
      managerIds: [MAYA],
    });
    expect(createRes.status).toBe(201);
    const space = ((await createRes.json()) as { id: string }).id;
    store.workspace.spaceMembers = store.workspace.spaceMembers.filter(
      (m) => !(m.spaceId === space && m.userId === ALEX)
    );
    store.users.get(MAYA)!.status = 'invited';

    const list = await call(fetch, alex, 'GET', '/v1/workspace/spaces/recovery');
    expect(list.status).toBe(200);
    const page = (await list.json()) as { data: { id: string }[] };
    expect(page.data.some((c) => c.id === space)).toBe(true);

    const recovered = await call(fetch, alex, 'POST', `/v1/workspace/spaces/${space}/recover`);
    expect(recovered.status).toBe(200);
  });

  test('foreign and malformed recovery cursors are 400', async () => {
    const { fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const recoveryScope = listScope({ recovery: 'spaces' });
    const validId = '0193b2c4-0000-7000-8000-0000000000aa';
    const encodeRaw = (obj: unknown) =>
      Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
    const cases = [
      // The ordinary Spaces list cursor (its own scope), replayed here.
      encodeWorkspaceCursor(listScope({ sort: 'name' }), { k: ['Handbook'], id: validId }),
      // Empty key array with valid UUID.
      encodeWorkspaceCursor(recoveryScope, { k: [], id: validId }),
      // Empty key string with valid UUID.
      encodeWorkspaceCursor(recoveryScope, { k: [''], id: validId }),
      // Valid key with non-UUID id.
      encodeWorkspaceCursor(recoveryScope, { k: ['Handbook'], id: 'not-a-uuid' }),
      // Missing scope.
      encodeRaw({ v: 1, k: ['Handbook'], id: validId }),
      // Unknown extra field.
      encodeRaw({ v: 1, scope: recoveryScope, k: ['Handbook'], id: validId, extra: 1 }),
      '!!!not-base64!!!',
    ];
    for (const cursor of cases) {
      const res = await call(fetch, alex, 'GET', `/v1/workspace/spaces/recovery?cursor=${encodeURIComponent(cursor)}`);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string; errors?: { field: string }[] } };
      expect(body.error.code).toBe('invalid_request');
      expect(body.error.errors?.map((e) => e.field)).toEqual(['/cursor']);
    }
  });
});
