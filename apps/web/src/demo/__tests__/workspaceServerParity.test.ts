// Parity with the Rust server for /v1/workspace (crates/achilles-workspace/src/spaces, settings.rs,
// assets/stars.rs, lists/query.rs and crates/achilles-server/src/workspace). Each block names the server rule it
// copies. The check order and the error codes follow the server, so a block fails while the demo answers otherwise.
import { describe, expect, test } from 'bun:test';
import usersFixture from '../fixtures/users.json';
import { createDemoFetch } from '../transport';

const idOf = (email: string): string => usersFixture.find((u) => u.email === email)!.id;
const ALEX = idOf('alex@rantai.test');
const MAYA = idOf('maya@rantai.test');

const ENGINEERING_TEAM = 'abba459e-8f2d-5ac3-900c-5b961a21b6ff';
const ENTERPRISE_PILOT = '4140ff2f-b509-52b5-ace3-81d443f38abd';
const NORTHSTAR_BRIEF = '0db64d98-e0dd-50f0-9ef7-1ca6b4477998';
const NO_SUCH_ID = '00000000-0000-4000-8000-000000000000';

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

describe('DELETE a star: the caller removes their own row, whether or not the asset is still viewable', () => {
  test('a member removed from a private Space can still unstar, and the starred list drops the asset', async () => {
    const fetch = createDemoFetch();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    expect((await call(fetch, alex, 'PUT', `/v1/workspace/spaces/${ENTERPRISE_PILOT}/members/${MAYA}`, { role: 'member' })).status).toBe(200);
    expect((await call(fetch, maya, 'PUT', `/v1/workspace/assets/${NORTHSTAR_BRIEF}/star`)).status).toBe(204);
    expect((await call(fetch, alex, 'DELETE', `/v1/workspace/spaces/${ENTERPRISE_PILOT}/members/${MAYA}`)).status).toBe(204);
    expect((await call(fetch, maya, 'GET', `/v1/workspace/assets/${NORTHSTAR_BRIEF}`)).status).toBe(404);

    expect((await call(fetch, maya, 'DELETE', `/v1/workspace/assets/${NORTHSTAR_BRIEF}/star`)).status).toBe(204);
    const starred = (await (await call(fetch, maya, 'GET', '/v1/workspace/assets?view=starred&limit=100')).json()) as {
      data: { id: string }[];
    };
    expect(starred.data.map((a) => a.id)).not.toContain(NORTHSTAR_BRIEF);
  });

  test('unstarring an asset that does not exist is 404 not_found, as the server answers', async () => {
    const fetch = createDemoFetch();
    const maya = await login(fetch, 'maya@rantai.test');

    const res = await call(fetch, maya, 'DELETE', `/v1/workspace/assets/${NO_SUCH_ID}/star`);
    expect(res.status).toBe(404);
    expect((await errorOf(res)).code).toBe('not_found');
  });
});

describe('PUT a member: the role is read before the Space is checked', () => {
  test('an empty body is 400 on /role', async () => {
    const fetch = createDemoFetch();
    const alex = await login(fetch, 'alex@rantai.test');

    const res = await call(fetch, alex, 'PUT', `/v1/workspace/spaces/${ENTERPRISE_PILOT}/members/${MAYA}`, {});
    expect(res.status).toBe(400);
    const error = await errorOf(res);
    expect(error.code).toBe('invalid_request');
    expect(error.errors).toEqual([expect.objectContaining({ field: '/role', code: 'invalid' })]);
  });
});

describe('PATCH workspace settings: the policy is read from the body', () => {
  test('an empty body is 400 on /spaceCreationPolicy', async () => {
    const fetch = createDemoFetch();
    const alex = await login(fetch, 'alex@rantai.test');

    const res = await call(fetch, alex, 'PATCH', '/v1/workspace/settings', {});
    expect(res.status).toBe(400);
    const error = await errorOf(res);
    expect(error.code).toBe('invalid_request');
    expect(error.errors).toEqual([expect.objectContaining({ field: '/spaceCreationPolicy', code: 'invalid' })]);
  });
});

describe('PATCH a team Space: teamId null clears the team', () => {
  test('the owner moves a team Space to company with teamId null, and the server answers 200', async () => {
    const fetch = createDemoFetch();
    const alex = await login(fetch, 'alex@rantai.test');
    const created = await call(fetch, alex, 'POST', '/v1/workspace/spaces', {
      name: 'Engineering extra',
      visibility: 'team',
      teamId: ENGINEERING_TEAM,
    });
    expect(created.status).toBe(201);
    const { id: spaceId } = (await created.json()) as { id: string };

    const patched = await call(fetch, alex, 'PATCH', `/v1/workspace/spaces/${spaceId}`, { visibility: 'company', teamId: null });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ visibility: 'company', teamId: null });
  });
});

describe('GET assets: kind= is no filter, and each comma-separated kind is trimmed', () => {
  test('an empty kind lists everything, and a kind with a leading space still filters', async () => {
    const fetch = createDemoFetch();
    const alex = await login(fetch, 'alex@rantai.test');
    for (const body of [
      { kind: 'base', title: 'Kind check base' },
      { kind: 'form', title: 'Kind check form' },
    ]) {
      expect((await call(fetch, alex, 'POST', '/v1/workspace/assets', body)).status).toBe(201);
    }
    const titles = async (query: string): Promise<string[]> => {
      const res = await call(fetch, alex, 'GET', `/v1/workspace/assets?view=my_drive&limit=100&${query}`);
      expect(res.status).toBe(200);
      return ((await res.json()) as { data: { title: string }[] }).data.map((a) => a.title);
    };

    expect(await titles('kind=')).toEqual(expect.arrayContaining(['Kind check base', 'Kind check form']));
    expect(await titles('kind=base,%20form')).toEqual(expect.arrayContaining(['Kind check base', 'Kind check form']));
    const formOnly = await titles('kind=%20form');
    expect(formOnly).toContain('Kind check form');
    expect(formOnly).not.toContain('Kind check base');
  });

  test('a cursor from one spelling of kind= pages a list asked with another', async () => {
    const fetch = createDemoFetch();
    const alex = await login(fetch, 'alex@rantai.test');
    for (const title of ['Cursor check A', 'Cursor check B']) {
      expect((await call(fetch, alex, 'POST', '/v1/workspace/assets', { kind: 'base', title })).status).toBe(201);
    }

    const first = await call(fetch, alex, 'GET', '/v1/workspace/assets?view=my_drive&limit=1&kind=base,%20form');
    expect(first.status).toBe(200);
    const { nextCursor } = (await first.json()) as { nextCursor: string | null };
    expect(nextCursor).not.toBeNull();

    const second = await call(fetch, alex, 'GET', `/v1/workspace/assets?view=my_drive&limit=1&kind=form,base&cursor=${nextCursor}`);
    expect(second.status).toBe(200);
  });
});

describe('a team Space names a team: a non-admin lead is refused 403 before any missing-team error', () => {
  test('a non-admin team lead who names a team that does not exist is 403 permission_denied', async () => {
    const fetch = createDemoFetch();
    const jordan = await login(fetch, 'jordan@rantai.test');

    const res = await call(fetch, jordan, 'POST', '/v1/workspace/spaces', { name: 'Lead team', visibility: 'team', teamId: NO_SUCH_ID });
    expect(res.status).toBe(403);
    expect((await errorOf(res)).code).toBe('permission_denied');
  });

  test('an owner who names a team that does not exist is 400 on /teamId', async () => {
    const fetch = createDemoFetch();
    const alex = await login(fetch, 'alex@rantai.test');

    const res = await call(fetch, alex, 'POST', '/v1/workspace/spaces', { name: 'Owner team', visibility: 'team', teamId: NO_SUCH_ID });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).errors).toEqual([expect.objectContaining({ field: '/teamId', code: 'invalid' })]);
  });

  test('PATCH: a non-admin team lead who moves a Space to a team that does not exist is 403', async () => {
    const fetch = createDemoFetch();
    const jordan = await login(fetch, 'jordan@rantai.test');
    const created = await call(fetch, jordan, 'POST', '/v1/workspace/spaces', {
      name: 'Lead team Space',
      visibility: 'team',
      teamId: ENGINEERING_TEAM,
    });
    expect(created.status).toBe(201);
    const { id: spaceId } = (await created.json()) as { id: string };

    const res = await call(fetch, jordan, 'PATCH', `/v1/workspace/spaces/${spaceId}`, { teamId: NO_SUCH_ID });
    expect(res.status).toBe(403);
  });
});

describe('POST a Space: the body is parsed before the guest is refused', () => {
  test('a guest naming no visibility is 400 on /visibility', async () => {
    const fetch = createDemoFetch();
    const taylor = await login(fetch, 'taylor@northstar.test');

    const res = await call(fetch, taylor, 'POST', '/v1/workspace/spaces', { name: 'G' });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).errors).toEqual([expect.objectContaining({ field: '/visibility' })]);
  });

  test('a guest naming a visibility is 403 permission_denied', async () => {
    const fetch = createDemoFetch();
    const taylor = await login(fetch, 'taylor@northstar.test');

    const res = await call(fetch, taylor, 'POST', '/v1/workspace/spaces', { name: 'G', visibility: 'company' });
    expect(res.status).toBe(403);
    expect((await errorOf(res)).code).toBe('permission_denied');
  });
});

describe('field errors carry the server codes: a missing required field is invalid', () => {
  test('a missing name, team, title, Space or move target is code invalid, never required', async () => {
    const fetch = createDemoFetch();
    const alex = await login(fetch, 'alex@rantai.test');

    const noTeam = await call(fetch, alex, 'POST', '/v1/workspace/spaces', { name: 'T', visibility: 'team' });
    expect((await errorOf(noTeam)).errors).toEqual([expect.objectContaining({ field: '/teamId', code: 'invalid' })]);

    const noName = await call(fetch, alex, 'POST', '/v1/workspace/spaces', { visibility: 'company' });
    expect((await errorOf(noName)).errors).toEqual([expect.objectContaining({ field: '/name', code: 'invalid' })]);

    const company = await call(fetch, alex, 'POST', '/v1/workspace/spaces', { name: 'Company T', visibility: 'company' });
    const { id: spaceId } = (await company.json()) as { id: string };
    const toTeam = await call(fetch, alex, 'PATCH', `/v1/workspace/spaces/${spaceId}`, { visibility: 'team' });
    expect((await errorOf(toTeam)).errors).toEqual([expect.objectContaining({ field: '/teamId', code: 'invalid' })]);

    const noTitle = await call(fetch, alex, 'POST', '/v1/workspace/assets', { kind: 'base' });
    expect((await errorOf(noTitle)).errors).toEqual([expect.objectContaining({ field: '/title', code: 'invalid' })]);

    const noSpace = await call(fetch, alex, 'GET', '/v1/workspace/assets?view=space&limit=10');
    expect((await errorOf(noSpace)).errors).toEqual([expect.objectContaining({ field: '/spaceId', code: 'invalid' })]);

    const target = (await (await call(fetch, alex, 'POST', '/v1/workspace/assets', { kind: 'base', title: 'Move target' })).json()) as { id: string };
    const noMove = await call(fetch, alex, 'POST', `/v1/workspace/assets/${target.id}/move`, {});
    expect((await errorOf(noMove)).errors).toEqual([expect.objectContaining({ field: '/spaceId', code: 'invalid' })]);
  });
});

describe('POST a Space: the first refusal follows the server, not the demo', () => {
  test('a missing visibility is named before a bad icon', async () => {
    const fetch = createDemoFetch();
    const alex = await login(fetch, 'alex@rantai.test');
    const res = await call(fetch, alex, 'POST', '/v1/workspace/spaces', { name: 'x', icon: 'bad' });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).errors).toEqual([expect.objectContaining({ field: '/visibility', code: 'invalid' })]);
  });

  test('a guest manager is named before a team that does not exist', async () => {
    const fetch = createDemoFetch();
    const alex = await login(fetch, 'alex@rantai.test');
    const body = { name: 'x', visibility: 'team', teamId: NO_SUCH_ID, managerIds: [idOf('taylor@northstar.test')] };
    const res = await call(fetch, alex, 'POST', '/v1/workspace/spaces', body);
    expect(res.status).toBe(400);
    expect((await errorOf(res)).errors).toEqual([expect.objectContaining({ field: '/managerIds/0', code: 'invalid' })]);
  });

  test.each([
    ['a mistyped list item before a missing visibility', { managerIds: [5] }, '/managerIds/0'],
    ['a bad name alone, although the team is missing too', { name: '', visibility: 'team' }, '/name'],
    ['a missing team, when an eligible manager is written in capitals', { name: 'x', visibility: 'team', teamId: NO_SUCH_ID, managerIds: [idOf('alex@rantai.test').toUpperCase()] }, '/teamId'],
    ['a NUL in the description', { name: 'x', visibility: 'company', description: 'a\0b' }, '/description'],
  ])('%s', async (_, body, field) => {
    const fetch = createDemoFetch();
    const alex = await login(fetch, 'alex@rantai.test');
    const res = await call(fetch, alex, 'POST', '/v1/workspace/spaces', body);
    expect(res.status).toBe(400);
    expect((await errorOf(res)).errors).toEqual([expect.objectContaining({ field })]);
  });
});
