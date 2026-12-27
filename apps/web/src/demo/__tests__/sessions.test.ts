// W1-8b acceptance: the demo transport keeps one browser session for the app and a cookie session per
// signed-in caller for the contract suites, and follows the demo persona.
import { describe, expect, it } from 'bun:test';
import orgFixture from '../fixtures/org.json';
import usersFixture from '../fixtures/users.json';
import { contractFetch, contractFixtures, createDemoFetch } from '../transport';

const OWNER = usersFixture[0];
const MEMBER = usersFixture.find((u) => u.orgRole === 'member')!;
const GUEST = usersFixture.find((u) => u.orgRole === 'guest')!;
const COOKIE = 'achilles_session';

type Fetch = ReturnType<typeof createDemoFetch>;

async function login(fetch: Fetch, email: string, password = 'anything'): Promise<string> {
  const res = await fetch('/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(200);
  const line = res.headers.getSetCookie().find((l) => l.startsWith(`${COOKIE}=`));
  expect(line).toBeDefined();
  expect(line).toContain('HttpOnly');
  expect(line).toContain('Path=/');
  return line!.split(';')[0].slice(COOKIE.length + 1);
}

async function meAs(fetch: Fetch, cookie?: string): Promise<Response> {
  return fetch('/v1/auth/me', cookie === undefined ? {} : { headers: { cookie: `${COOKIE}=${cookie}` } });
}

describe('demo transport sessions', () => {
  it('names the capabilities it was built with', async () => {
    const fetch = createDemoFetch({ capabilities: ['admin', 'contacts'] });
    const me = (await (await meAs(fetch)).json()) as { capabilities: string[] };
    expect(me.capabilities).toEqual(['admin', 'contacts']);
  });

  it('resolves a cookie to its own session, separate from the browser session', async () => {
    const fetch = createDemoFetch();
    const cookie = await login(fetch, MEMBER.email);
    const asMember = (await (await meAs(fetch, cookie)).json()) as { user: { id: string } };
    expect(asMember.user.id).toBe(MEMBER.id);
    // Two cookie logins never disturb each other.
    const other = await login(fetch, GUEST.email);
    expect(((await (await meAs(fetch, other)).json()) as { user: { id: string } }).user.id).toBe(GUEST.id);
    expect(((await (await meAs(fetch, cookie)).json()) as { user: { id: string } }).user.id).toBe(MEMBER.id);
  });

  it('answers 401 for an unknown session cookie, even when the browser session is signed in', async () => {
    const fetch = createDemoFetch();
    expect((await meAs(fetch)).status).toBe(200);
    expect((await meAs(fetch, 'not-a-session')).status).toBe(401);
  });

  it('signs only the cookie session out on logout with a cookie', async () => {
    const fetch = createDemoFetch();
    const cookie = await login(fetch, MEMBER.email);
    const out = await fetch('/v1/auth/logout', { method: 'POST', headers: { cookie: `${COOKIE}=${cookie}` } });
    expect(out.status).toBe(204);
    expect((await meAs(fetch, cookie)).status).toBe(401);
    expect((await meAs(fetch)).status).toBe(200);
  });

  it('acts as the persona the app switches to', async () => {
    const fetch = createDemoFetch();
    fetch.setActingUser(GUEST.id);
    const me = (await (await meAs(fetch)).json()) as { user: { id: string }; organization: { id: string; role: string } };
    expect(me.user.id).toBe(GUEST.id);
    expect(me.organization).toMatchObject({ id: orgFixture.id, role: 'guest' });
  });

  it('restores the fixtures and the default persona on reset()', async () => {
    const fetch = createDemoFetch();
    fetch.setActingUser(OWNER.id);
    const invite = await fetch('/v1/admin/users/invites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'new.person@example.test', displayName: 'New Person', role: 'member' }),
    });
    expect(invite.status).toBe(201);
    const count = async () => ((await (await fetch('/v1/admin/users?limit=200')).json()) as { data: unknown[] }).data.length;
    expect(await count()).toBe(usersFixture.length + 1);
    fetch.setActingUser(GUEST.id);
    fetch.reset();
    expect(((await (await meAs(fetch)).json()) as { user: { id: string } }).user.id).toBe(OWNER.id);
    expect(await count()).toBe(usersFixture.length);
  });
});

describe('contract target', () => {
  it('has no browser session: a call without a cookie is 401, like the server', async () => {
    expect((await contractFetch('/v1/auth/me')).status).toBe(401);
  });

  it('names admin, calendar events, recurrence, RSVP, notifications and settings, chat, contacts, meetings, notifications and the W2-7 directory capabilities, like the server', async () => {
    const user = await contractFixtures.createUser({ role: 'member' });
    const cookie = await login(contractFetch, user.email, user.password);
    const me = (await (await meAs(contractFetch, cookie)).json()) as { capabilities: string[]; organization: { id: string } };
    expect([...me.capabilities].sort()).toEqual([
      'admin',
      'admin.chats',
      'admin.departments',
      'admin.groups',
      'approvals',
      'calendar.events',
      'calendar.notifications',
      'calendar.recurrence',
      'calendar.rsvp',
      'calendar.settings',
      'calls',
      'chat',
      'contacts',
      'contacts.departments',
      'contacts.groups',
      'docs.comments',
      'docs.versions',
      'drive.versions',
      'meetings',
      'meetings.host',
      'meetings.recording',
      'notifications',
      'slides.comments',
      'tasks',
      'workspace',
    ]);
    expect(me.organization.id).toBe(user.orgId);
  });

  it('checks the password of a user the fixtures created', async () => {
    const user = await contractFixtures.createUser();
    const res = await contractFetch('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: user.email, password: `${user.password}x` }),
    });
    expect(res.status).toBe(401);
  });
});
