// The demo door deletes Spaces exactly as the server does: empty only, managers only,
// a team default kept, Trash still counting as contents, and every former member framed.
import { describe, expect, test } from 'bun:test';
import usersFixture from '../fixtures/users.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';
import { guestSpaceKey } from '../workspaceStore';

function userByEmail(email: string): string {
  return usersFixture.find((u) => u.email === email)!.id;
}

const ALEX = userByEmail('alex@rantai.test');
const MAYA = userByEmail('maya@rantai.test');
const DAVID = userByEmail('david@rantai.test');
const TAYLOR = userByEmail('taylor@northstar.test');
const ORG = 'd4e46990-03ec-576f-bd57-a649023a8125';
const ENGINEERING_SPACE = '00637132-63b1-519f-89a2-5521e22275b6';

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

async function call(
  fetch: Fetch,
  cookie: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  return fetch(path, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function errorCode(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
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

async function createPrivateSpace(fetch: Fetch, cookie: string, name: string): Promise<string> {
  const res = await call(fetch, cookie, 'POST', '/v1/workspace/spaces', {
    name,
    visibility: 'private',
    managerIds: [MAYA],
    memberIds: [DAVID],
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

describe('deleting a Space on the demo door', () => {
  test('deletes an empty Space, frames its people, and audits the deletion', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const space = await createPrivateSpace(fetch, alex, 'Delete Me');
    const mayaFrames = listen(store, MAYA);

    const res = await call(fetch, alex, 'DELETE', `/v1/workspace/spaces/${space}`);
    expect(res.status).toBe(204);
    expect(store.workspace.spaces.has(space)).toBe(false);
    expect(store.workspace.spaceMembers.some((m) => m.spaceId === space)).toBe(false);

    const gone = await call(fetch, alex, 'GET', `/v1/workspace/spaces/${space}`);
    expect(gone.status).toBe(404);

    const audit = store.auditLogs.filter(
      (r) => r.action === 'workspace.space_deleted' && r.objectId === space,
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.metadata).toEqual({ visibility: 'private', name: 'Delete Me' });
    expect(audit[0]?.actorId).toBe(ALEX);
    expect(
      mayaFrames.some((f) => f.type === 'permission.revoked' && f.data.spaceId === space),
    ).toBe(true);
  });

  test('answers 404 to a non-viewer and 403 to a viewer, a guest viewer included', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const david = await login(fetch, 'david@rantai.test');
    const hannah = await login(fetch, 'hannah@rantai.test');
    const taylor = await login(fetch, 'taylor@northstar.test');
    const space = await createPrivateSpace(fetch, alex, 'Guarded Room');

    const outsider = await call(fetch, hannah, 'DELETE', `/v1/workspace/spaces/${space}`);
    expect(outsider.status).toBe(404);
    expect(await errorCode(outsider)).toBe('not_found');

    const viewer = await call(fetch, david, 'DELETE', `/v1/workspace/spaces/${space}`);
    expect(viewer.status).toBe(403);
    expect(await errorCode(viewer)).toBe('permission_denied');

    store.workspace.guestSpaceAccess.set(guestSpaceKey(ORG, space, TAYLOR), {
      viewer: true,
      editor: false,
    });
    const guest = await call(fetch, taylor, 'DELETE', `/v1/workspace/spaces/${space}`);
    expect(guest.status).toBe(403);
    expect(await errorCode(guest)).toBe('permission_denied');
    expect(store.workspace.spaces.has(space)).toBe(true);
  });

  test('keeps a team default Space until a team lets it go, and shows the flag', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');

    const shown = await call(fetch, alex, 'GET', `/v1/workspace/spaces/${ENGINEERING_SPACE}`);
    expect(shown.status).toBe(200);
    expect(((await shown.json()) as { isTeamDefault: boolean }).isTeamDefault).toBe(true);
    const refusedDefault = await call(fetch, alex, 'DELETE', `/v1/workspace/spaces/${ENGINEERING_SPACE}`);
    expect(refusedDefault.status).toBe(409);
    expect(await errorCode(refusedDefault)).toBe('space_team_default');

    const space = await createPrivateSpace(fetch, alex, 'Soon Default');
    const team = [...store.teams.values()].find((t) => t.orgId === ORG)!;
    team.defaultSpaceId = space;
    const linked = await call(fetch, alex, 'GET', `/v1/workspace/spaces/${space}`);
    expect(((await linked.json()) as { isTeamDefault: boolean }).isTeamDefault).toBe(true);
    const refused = await call(fetch, alex, 'DELETE', `/v1/workspace/spaces/${space}`);
    expect(refused.status).toBe(409);
    expect(await errorCode(refused)).toBe('space_team_default');

    team.defaultSpaceId = null;
    const unlinked = await call(fetch, alex, 'GET', `/v1/workspace/spaces/${space}`);
    expect(((await unlinked.json()) as { isTeamDefault: boolean }).isTeamDefault).toBe(false);
    expect((await call(fetch, alex, 'DELETE', `/v1/workspace/spaces/${space}`)).status).toBe(204);
  });

  test('keeps a Space holding files, Trash included, until the files are purged', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const space = await createPrivateSpace(fetch, alex, 'Busy Room');

    const created = await call(fetch, alex, 'POST', '/v1/workspace/assets', {
      kind: 'base',
      title: 'Kept file',
      spaceId: space,
    });
    expect(created.status).toBe(201);
    const asset = ((await created.json()) as { id: string }).id;

    const live = await call(fetch, alex, 'DELETE', `/v1/workspace/spaces/${space}`);
    expect(live.status).toBe(409);
    expect(await errorCode(live)).toBe('space_not_empty');

    expect(
      (await call(fetch, alex, 'POST', `/v1/workspace/assets/${asset}/trash`)).status,
    ).toBe(200);
    const trashed = await call(fetch, alex, 'DELETE', `/v1/workspace/spaces/${space}`);
    expect(trashed.status).toBe(409);
    expect(await errorCode(trashed)).toBe('space_not_empty');
    expect(store.workspace.spaces.has(space)).toBe(true);

    expect(
      (await call(fetch, alex, 'DELETE', `/v1/workspace/assets/${asset}`)).status,
    ).toBe(204);
    expect((await call(fetch, alex, 'DELETE', `/v1/workspace/spaces/${space}`)).status).toBe(204);
    expect(store.workspace.spaces.has(space)).toBe(false);
  });
});
