// Parity with the Rust server for /v1/workspace (crates/achilles-workspace/src/spaces, settings.rs,
// assets/stars.rs, lists/query.rs and crates/achilles-server/src/workspace). Each block names the server rule it
// copies. The check order and the error codes follow the server, so a block fails while the demo answers otherwise.
import { describe, expect, test } from 'bun:test';
import usersFixture from '../fixtures/users.json';
import { createDemoFetch } from '../transport';

const idOf = (email: string): string => usersFixture.find((u) => u.email === email)!.id;
const ALEX = idOf('alex@rantai.test');
const MAYA = idOf('maya@rantai.test');


type Fetch = ReturnType<typeof createDemoFetch>;
interface FieldErr { field: string; code: string }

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

/** The error envelope's code and, for invalid_request, its field errors. */
async function errorOf(res: Response): Promise<{ code: string; errors?: FieldErr[] }> {
  return ((await res.json()) as { error: { code: string; errors?: FieldErr[] } }).error;
}

interface MemberRow { userId: string; role: string }

/** The member rows of one Space, as the caller sees them (the caller must be able to view it). */
async function membersOf(fetch: Fetch, cookie: string, spaceId: string): Promise<MemberRow[]> {
  const res = await call(fetch, cookie, 'GET', `/v1/workspace/spaces/${spaceId}/members`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: MemberRow[] }).data;
}

describe('PATCH a Space to private: the caller joins only when no manager is left', () => {
  test('a Space that already names a manager keeps the owner out, and the named manager is listed once', async () => {
    const fetch = createDemoFetch();
    const owner = await login(fetch, 'alex@rantai.test');
    const created = await call(fetch, owner, 'POST', '/v1/workspace/spaces', {
      name: 'Parity company',
      visibility: 'company',
      managerIds: [MAYA],
    });
    expect(created.status).toBe(201);
    const { id: spaceId } = (await created.json()) as { id: string };

    const patched = await call(fetch, owner, 'PATCH', `/v1/workspace/spaces/${spaceId}`, { visibility: 'private' });
    expect(patched.status).toBe(200);
    expect((await call(fetch, owner, 'GET', `/v1/workspace/spaces/${spaceId}`)).status).toBe(404);

    const maya = await login(fetch, 'maya@rantai.test');
    const rows = await membersOf(fetch, maya, spaceId);
    expect(rows.filter((r) => r.userId === MAYA).map((r) => r.role)).toEqual(['manager']);
    expect(rows.some((r) => r.userId === ALEX)).toBe(false);
  });

  test('a caller who already holds a manager row gets no second row', async () => {
    const fetch = createDemoFetch();
    const owner = await login(fetch, 'alex@rantai.test');
    const created = await call(fetch, owner, 'POST', '/v1/workspace/spaces', {
      name: 'Parity owner manager',
      visibility: 'company',
      managerIds: [ALEX],
    });
    const { id: spaceId } = (await created.json()) as { id: string };

    expect((await call(fetch, owner, 'PATCH', `/v1/workspace/spaces/${spaceId}`, { visibility: 'private' })).status).toBe(200);

    const rows = await membersOf(fetch, owner, spaceId);
    expect(rows.filter((r) => r.userId === ALEX).map((r) => r.role)).toEqual(['manager']);
  });
});

describe('POST a private Space: the creator is its manager and leaves memberIds', () => {
  test('a member under all_members who names their own id as a member manages the Space', async () => {
    const fetch = createDemoFetch();
    const owner = await login(fetch, 'alex@rantai.test');
    expect((await call(fetch, owner, 'PATCH', '/v1/workspace/settings', { spaceCreationPolicy: 'all_members' })).status).toBe(200);

    const maya = await login(fetch, 'maya@rantai.test');
    const created = await call(fetch, maya, 'POST', '/v1/workspace/spaces', {
      name: 'Maya private',
      visibility: 'private',
      memberIds: [MAYA],
    });
    expect(created.status).toBe(201);
    const space = (await created.json()) as { id: string; access: { role: string; canManage: boolean } };
    expect(space.access).toEqual({ role: 'manager', canManage: true, canCreateAssets: true });

    const rows = await membersOf(fetch, maya, space.id);
    expect(rows.filter((r) => r.userId === MAYA).map((r) => r.role)).toEqual(['manager']);
  });

  test('the owner who names their own id as a member of a private Space manages it, listed once', async () => {
    const fetch = createDemoFetch();
    const owner = await login(fetch, 'alex@rantai.test');

    const created = await call(fetch, owner, 'POST', '/v1/workspace/spaces', {
      name: 'Owner private',
      visibility: 'private',
      memberIds: [ALEX],
    });
    expect(created.status).toBe(201);
    const space = (await created.json()) as { id: string; access: { role: string } };
    expect(space.access.role).toBe('manager');

    const rows = await membersOf(fetch, owner, space.id);
    expect(rows.filter((r) => r.userId === ALEX).map((r) => r.role)).toEqual(['manager']);
  });
});

describe('GET settings: canCreateSpace is the rule POST /spaces applies', () => {
  test('a team lead can create a Space under the default admins_and_leads policy', async () => {
    const fetch = createDemoFetch();
    const jordan = await login(fetch, 'jordan@rantai.test');

    const settings = await call(fetch, jordan, 'GET', '/v1/workspace/settings');
    expect(settings.status).toBe(200);
    expect(await settings.json()).toMatchObject({ spaceCreationPolicy: 'admins_and_leads', canCreateSpace: true });
    expect((await call(fetch, jordan, 'POST', '/v1/workspace/spaces', { name: 'Lead company', visibility: 'company' })).status).toBe(201);
  });

  test('a member who leads no team cannot create a Space by default', async () => {
    const fetch = createDemoFetch();
    const maya = await login(fetch, 'maya@rantai.test');

    const settings = await call(fetch, maya, 'GET', '/v1/workspace/settings');
    expect(await settings.json()).toMatchObject({ canCreateSpace: false });
    expect((await call(fetch, maya, 'POST', '/v1/workspace/spaces', { name: 'Maya company', visibility: 'company' })).status).toBe(403);
  });
});

