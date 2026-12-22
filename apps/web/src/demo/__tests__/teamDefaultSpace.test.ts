// The demo door carries the same defaultSpaceId rules as the server (W4-28): owners
// and admins link a company Space or this team's Space, null clears it, and every
// other Space gives the one 400 at /defaultSpaceId.
import { describe, expect, test } from 'bun:test';
import usersFixture from '../fixtures/users.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const MAYA = usersFixture.find((u) => u.email === 'maya@rantai.test')!.id;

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

async function createSpace(fetch: Fetch, cookie: string, body: Record<string, unknown>): Promise<string> {
  const res = await call(fetch, cookie, 'POST', '/v1/workspace/spaces', body);
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function createTeam(fetch: Fetch, cookie: string, handle: string): Promise<string> {
  const res = await call(fetch, cookie, 'POST', '/v1/teams', {
    handle,
    name: handle,
    leadId: MAYA,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

describe('PATCH team defaultSpaceId on the demo door', () => {
  test('links a company Space, clears with null, and refuses hidden Spaces with one message', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const team = await createTeam(fetch, alex, 'default-space-team');
    const company = await createSpace(fetch, alex, { name: 'Handbook', visibility: 'company' });
    const priv = await createSpace(fetch, alex, {
      name: 'Private',
      visibility: 'private',
      managerIds: [usersFixture[0].id],
    });

    const patch = (cookie: string, body: unknown) => call(fetch, cookie, 'PATCH', `/v1/teams/${team}`, body);

    // The lead (a plain member here) may not set it.
    const denied = await patch(maya, { defaultSpaceId: company });
    expect(denied.status).toBe(403);

    const spaceRecord = store.workspace.spaces.get(company)!;
    spaceRecord.updatedAt = '2000-01-01T00:00:00.000Z';
    const linked = await patch(alex, { defaultSpaceId: company });
    expect(linked.status).toBe(200);
    expect(((await linked.json()) as { defaultSpaceId: string }).defaultSpaceId).toBe(company);
    // Linking moves the Space's updatedAt, as on the server, and the audit names the field.
    expect(spaceRecord.updatedAt).not.toBe('2000-01-01T00:00:00.000Z');
    const linkAudit = store.auditLogs.filter((r) => r.action === 'team.updated' && r.objectId === team).at(-1);
    expect(linkAudit?.metadata).toEqual({ fields: ['defaultSpaceId'] });

    const messages: string[] = [];
    for (const bad of ['not-a-uuid', priv, '94bcde57-5863-5a56-8dac-48bc39c90cef']) {
      const res = await patch(alex, { defaultSpaceId: bad });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string; errors?: { field: string; message: string }[] } };
      expect(body.error.code).toBe('invalid_request');
      expect(body.error.errors?.map((e) => e.field)).toEqual(['/defaultSpaceId']);
      messages.push(body.error.errors![0].message);
    }
    expect(new Set(messages).size).toBe(1);

    // null while autoSpace turns on is refused; an id in the same call skips provision.
    const refused = await patch(alex, { autoSpace: true, defaultSpaceId: null });
    expect(refused.status).toBe(400);
    const withAuto = await patch(alex, { autoSpace: true, defaultSpaceId: company });
    expect(withAuto.status).toBe(200);
    const teamBody = (await withAuto.json()) as { autoSpace: boolean; defaultSpaceId: string };
    expect(teamBody.autoSpace).toBe(true);
    expect(teamBody.defaultSpaceId).toBe(company);

    // Repeating the link beside a rename leaves the Space alone, and the Space's own PATCH may not name a team.
    spaceRecord.updatedAt = '2000-01-01T00:00:00.000Z';
    expect((await patch(alex, { name: 'Renamed', defaultSpaceId: company })).status).toBe(200);
    expect(spaceRecord.updatedAt).toBe('2000-01-01T00:00:00.000Z');
    const moved = await call(fetch, alex, 'PATCH', `/v1/workspace/spaces/${company}`, { teamId: team });
    expect(moved.status).toBe(409);
    expect(((await moved.json()) as { error: { code: string } }).error.code).toBe('conflict');

    const cleared = await patch(alex, { autoSpace: false, defaultSpaceId: null });
    expect(cleared.status).toBe(200);
    expect(((await cleared.json()) as { defaultSpaceId: string | null }).defaultSpaceId).toBeNull();
    // Clearing moves the old Space's updatedAt too.
    expect(spaceRecord.updatedAt).not.toBe('2000-01-01T00:00:00.000Z');
  });

  test('the automatic Space is named in the audit, and deleting a team moves its linked company Space', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const auto = await createTeam(fetch, alex, 'auto-audit-team');
    store.teams.get(auto)!.autoSpace = false;
    store.teams.get(auto)!.defaultSpaceId = null;
    expect((await call(fetch, alex, 'PATCH', `/v1/teams/${auto}`, { autoSpace: true })).status).toBe(200);
    const audit = store.auditLogs.filter((r) => r.action === 'team.updated' && r.objectId === auto).at(-1);
    expect(audit?.metadata).toEqual({ fields: ['autoSpace', 'defaultSpaceId'] });

    const linked = await createTeam(fetch, alex, 'deleted-link-team');
    const company = await createSpace(fetch, alex, { name: 'Shared', visibility: 'company' });
    expect((await call(fetch, alex, 'PATCH', `/v1/teams/${linked}`, { defaultSpaceId: company })).status).toBe(200);
    const record = store.workspace.spaces.get(company)!;
    record.updatedAt = '2000-01-01T00:00:00.000Z';
    expect((await call(fetch, alex, 'DELETE', `/v1/teams/${linked}`)).status).toBe(204);
    expect(record.updatedAt).not.toBe('2000-01-01T00:00:00.000Z');
  });
});
