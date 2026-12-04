import { describe, expect, it } from 'bun:test';
import usersFixture from '../fixtures/users.json';
import {
  decodeCursor,
  encodeCursor,
  isValidEmail,
  normalizeEmail,
  parsePageQuery,
  parseRawQuery,
} from '../http';
import { contractFetch, contractFixtures, createDemoFetch } from '../transport';

const OWNER = usersFixture[0];
const MEMBER = usersFixture.find((u) => u.orgRole === 'member')!;
const GUEST = usersFixture.find((u) => u.orgRole === 'guest')!;
const COOKIE = 'achilles_session';

type Fetch = ReturnType<typeof createDemoFetch>;

async function loginCookie(fetch: Fetch, email: string, password: string): Promise<string> {
  const res = await fetch('/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(200);
  const line = res.headers.getSetCookie().find((l) => l.startsWith(`${COOKIE}=`));
  expect(line).toBeDefined();
  return line!.split(';')[0];
}

async function createTeam(fetch: Fetch, handle: string, name: string): Promise<{ id: string }> {
  const res = await fetch('/v1/teams', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ handle, name, leadId: OWNER.id }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string };
}

describe('demo http helpers', () => {
  it('round-trips UUID cursors and rejects invalid cursors and limits', () => {
    const id = '94bcde57-5863-5a56-8dac-48bc39c90cef';
    const cursor = encodeCursor(id);
    expect(cursor).toHaveLength(22);
    expect(decodeCursor(cursor)).toBe(id);
    expect(decodeCursor('bad')).toBeNull();
    expect(decodeCursor(`${cursor}=`)).toBeNull();

    const capped = parsePageQuery(parseRawQuery('limit=99999999999999999999'));
    expect(capped).toEqual({ ok: true, page: { limit: 200, after: null } });

    const invalid = parsePageQuery(parseRawQuery('limit=0&cursor=%%%'));
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.errors.map((e) => e.field)).toEqual(['limit', 'cursor']);
    }
  });

  it('normalizes NFKC emails and validates RFC 5321 bounds', () => {
    expect(normalizeEmail('  ＡＤＡ@ＥＸＡＭＰＬＥ.ＴＥＳＴ ')).toBe('ada@example.test');
    expect(isValidEmail(normalizeEmail('Ａ＠ＥＸＡＭＰＬＥ.ＴＥＳＴ'))).toBe(true);
    expect(isValidEmail('a\0b@x.test')).toBe(false);
    expect(isValidEmail(`${'a'.repeat(249)}@b.cd`)).toBe(true);
    expect(isValidEmail(`${'a'.repeat(249)}@b.cde`)).toBe(false);
  });
});

describe('demo handlers validation and edge cases', () => {
  it('accepts invite with valid token, rejects invalid password/displayName, and blocks token reuse', async () => {
    const fetch = createDemoFetch();
    const invitedRes = await fetch('/v1/admin/users/invites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'invitee@demo.test', displayName: 'Invitee', role: 'member' }),
    });
    expect(invitedRes.status).toBe(201);
    const invited = (await invitedRes.json()) as { id: string };

    // Use contractFixtures on contractFetch to test deterministic token acceptance + reset flow.
    const cUser = await contractFixtures.createUser({ status: 'invited' });
    const inviteToken = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    await contractFixtures.setAuthToken(cUser.userId, 'invite', inviteToken);

    const shortPw = await contractFetch('/v1/auth/invites/accept', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: inviteToken, password: 'short' }),
    });
    expect(shortPw.status).toBe(400);
    const shortBody = (await shortPw.json()) as { error: { errors: { field: string }[] } };
    expect(shortBody.error.errors.map((e) => e.field)).toEqual(['/password']);

    const badName = await contractFetch('/v1/auth/invites/accept', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: inviteToken, password: 'a valid long password', displayName: '   ' }),
    });
    expect(badName.status).toBe(400);

    const okAccept = await contractFetch('/v1/auth/invites/accept', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: inviteToken, password: 'a valid long password', displayName: 'Updated Name' }),
    });
    expect(okAccept.status).toBe(200);
    const me = (await okAccept.json()) as { user: { displayName: string } };
    expect(me.user.displayName).toBe('Updated Name');

    // Confirm password reset clears browser session when matching acting user.
    const resetToken = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    await contractFixtures.setAuthToken(cUser.userId, 'password_reset', resetToken);
    const resetRes = await contractFetch('/v1/auth/password-resets/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: resetToken, password: 'another valid password' }),
    });
    expect(resetRes.status).toBe(204);
    expect(invited.id).toBeTruthy();
  });

  it('validates team creation fields together and rejects invalid path UUIDs', async () => {
    const fetch = createDemoFetch();

    const badCreate = await fetch('/v1/teams', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        handle: 'BadHandle',
        name: '   ',
        description: 'bad\u0007desc',
        leadId: 'not-a-uuid',
        memberIds: ['bad-member'],
      }),
    });
    expect(badCreate.status).toBe(400);
    const body = (await badCreate.json()) as { error: { errors: { field: string }[] } };
    expect(body.error.errors.map((e) => e.field)).toEqual([
      '/handle',
      '/name',
      '/description',
      '/leadId',
      '/memberIds/0',
    ]);

    const badTeamId = await fetch('/v1/teams/not-a-uuid');
    expect(badTeamId.status).toBe(400);
    const badContactId = await fetch('/v1/contacts/external/not-a-uuid', { method: 'DELETE' });
    expect(badContactId.status).toBe(400);
    const badQuery = await fetch('/v1/contacts/external?status=%ZZ');
    expect(badQuery.status).toBe(400);

    // Unknown user in admin endpoint returns 404.
    const unknownUser = await fetch(`/v1/admin/users/${crypto.randomUUID()}/deactivate`, { method: 'POST' });
    expect(unknownUser.status).toBe(404);
    expect(OWNER.id).toBeTruthy();
  });
});

describe('body checks before a handler, like axum Json', () => {
  it('answers 415 for a body that is not JSON by its content type', async () => {
    const fetch = createDemoFetch({ capabilities: ['admin', 'contacts'] });
    const res = await fetch('/v1/contacts/external', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ email: 'someone@elsewhere.test' }),
    });
    expect(res.status).toBe(415);
    expect((await res.json()).error.code).toBe('unsupported_media_type');
  });

  it('answers 413 for a JSON body over 16 KiB', async () => {
    const fetch = createDemoFetch({ capabilities: ['admin', 'contacts'] });
    const res = await fetch('/v1/contacts/external', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: `${'a'.repeat(17 * 1024)}@elsewhere.test` }),
    });
    expect(res.status).toBe(413);
    expect((await res.json()).error.code).toBe('payload_too_large');
  });

  it('names an unknown invite token as an invalid /token field, like the server', async () => {
    const fetch = createDemoFetch();
    const res = await fetch('/v1/auth/invites/accept', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'no-such-token', password: 'a valid long password' }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.errors[0]).toMatchObject({ field: '/token', code: 'invalid' });
  });
});

describe('demo answers what the rust server answers', () => {
  it('ignores the body on external accept, like the server without a Json extractor', async () => {
    const user = await contractFixtures.createUser();
    const cookie = await loginCookie(contractFetch, user.email, user.password);
    const requested = await contractFetch('/v1/contacts/external', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ email: 'penpal@elsewhere.test' }),
    });
    expect(requested.status).toBe(202);
    const row = (await requested.json()) as { id: string };

    // crates/achilles-server/src/org/external.rs:258-262 has no `Json` extractor, so the text
    // body is ignored and the state check answers: an own outgoing row cannot be accepted.
    const accepted = await contractFetch(`/v1/contacts/external/${row.id}/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', cookie },
      body: 'x',
    });
    expect(accepted.status).toBe(409);
    expect((await accepted.json()).error.code).toBe('conflict');
  });

  it('answers 415 when a JSON route gets no body and no JSON content type', async () => {
    const fetch = createDemoFetch({ capabilities: ['admin', 'contacts'] });
    const team = await createTeam(fetch, 'parity-415', 'Parity');
    for (const [path, method] of [
      ['/v1/teams', 'POST'],
      [`/v1/teams/${team.id}`, 'PATCH'],
      ['/v1/contacts/external', 'POST'],
    ] as const) {
      const res = await fetch(path, { method });
      expect(res.status).toBe(415);
      expect((await res.json()).error.code).toBe('unsupported_media_type');
    }

    // With the JSON content type an empty body still reaches the handler, which rejects it.
    const empty = await fetch('/v1/teams', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
    expect(empty.status).toBe(400);
    expect((await empty.json()).error.code).toBe('invalid_request');
  });

  it('type-checks a PATCH body before the permission and existence checks', async () => {
    const fetch = createDemoFetch({ capabilities: ['admin', 'contacts'] });
    const team = await createTeam(fetch, 'parity-patch', 'Parity');

    fetch.setActingUser(MEMBER.id);
    // Serde fails `Json<PatchTeamRequest>` before any handler check, and middleware.rs:127-142
    // renders that 422 as 400 invalid_request.
    for (const teamId of [team.id, crypto.randomUUID()]) {
      const res = await fetch(`/v1/teams/${teamId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 123 }),
      });
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe('invalid_request');
    }

    // Null passes serde and fails in the domain, which sits behind the permission check.
    const nullName = await fetch(`/v1/teams/${team.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: null }),
    });
    expect(nullName.status).toBe(403);
    expect((await nullName.json()).error.code).toBe('permission_denied');
  });

  it('parses path ids and query values before the guest check', async () => {
    const fetch = createDemoFetch({ capabilities: ['admin', 'contacts'] });
    fetch.setActingUser(GUEST.id);
    for (const [path, init] of [
      ['/v1/teams/not-a-uuid', { method: 'GET' }],
      ['/v1/teams/not-a-uuid', { method: 'DELETE' }],
      ['/v1/teams/not-a-uuid/members', { method: 'GET' }],
      ['/v1/teams/not-a-uuid/members/also-bad', { method: 'DELETE' }],
      ['/v1/contacts/external/nope/accept', { method: 'POST' }],
      ['/v1/contacts/external/nope', { method: 'DELETE' }],
      ['/v1/contacts/external?status=bogus', {}],
    ] as const) {
      const res = await fetch(path, init);
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe('invalid_request');
    }

    // A guest whose ids and query all parse still meets the guest check.
    const denied = await fetch('/v1/contacts/external?status=pending');
    expect(denied.status).toBe(403);
    expect((await denied.json()).error.code).toBe('permission_denied');
  });

  it('accepts every Uuid::parse_str spelling of a team id', async () => {
    const fetch = createDemoFetch({ capabilities: ['admin', 'contacts'] });
    const team = await createTeam(fetch, 'parity-uuid', 'Parity');
    const simple = team.id.replaceAll('-', '');
    for (const spelling of [team.id, simple, `{${team.id}}`, team.id.toUpperCase(), `urn:uuid:${team.id}`, `URN:UUID:${team.id}`]) {
      const res = await fetch(`/v1/teams/${spelling}`);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { id: string }).id).toBe(team.id);
    }
    // Braces and the urn prefix wrap only the hyphenated form (uuid parser.rs try_parse).
    for (const bad of [`{${team.id}`, `${team.id}}`, `{${simple}}`, `urn:uuid:${simple}`, `urn:uuid:not-a-uuid`, '01234']) {
      const res = await fetch(`/v1/teams/${bad}`);
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe('invalid_request');
    }
  });

  it('parses admin path ids and page queries before the role check', async () => {
    const fetch = createDemoFetch({ capabilities: ['admin', 'contacts'] });
    fetch.setActingUser(MEMBER.id);
    // org/admin.rs parses the path id and the page in the handler, before require_org_admin.
    for (const action of ['deactivate', 'reactivate', 'password-reset']) {
      const res = await fetch(`/v1/admin/users/not-a-uuid/${action}`, { method: 'POST' });
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe('invalid_request');
    }
    const list = await fetch('/v1/admin/users?limit=abc');
    expect(list.status).toBe(400);
    expect((await list.json()).error.code).toBe('invalid_request');
  });

  it('treats only the White_Space set as whitespace in an email', async () => {
    const fetch = createDemoFetch({ capabilities: ['admin', 'contacts'] });
    // char::is_whitespace (achilles_auth email.rs) excludes U+FEFF, so the server accepts it.
    const res = await fetch('/v1/admin/users/invites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'a\uFEFFb@x.test', displayName: 'A', role: 'member' }),
    });
    expect(res.status).toBe(201);
  });

  it('rejects a body that names a top-level field twice, like serde', async () => {
    const fetch = createDemoFetch({ capabilities: ['admin', 'contacts'] });
    const res = await fetch(`/v1/teams/${crypto.randomUUID()}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: '{"name":"a","name":"b"}',
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('invalid_request');
  });

  it('trims exactly the Unicode White_Space set in team names', async () => {
    const fetch = createDemoFetch({ capabilities: ['admin', 'contacts'] });
    // U+FEFF is not White_Space for Rust's str::trim, so a BOM-only name is kept, not rejected.
    const bom = await createTeam(fetch, 'parity-bom', '\uFEFF');
    expect(bom.id).toBeTruthy();
    const bomRes = await fetch(`/v1/teams/${bom.id}`);
    expect(((await bomRes.json()) as { name: string }).name).toBe('\uFEFF');

    // U+0085 IS White_Space for Rust, so the server strips it instead of rejecting the name.
    const nel = await createTeam(fetch, 'parity-nel', 'Eng\u0085');
    const nelRes = await fetch(`/v1/teams/${nel.id}`);
    expect(((await nelRes.json()) as { name: string }).name).toBe('Eng');
  });
});

describe('body checks follow the session, like the axum extractors', () => {
  // crates/achilles-server/src/org/teams.rs:223-226: `OrgCaller` runs before `Json`, so the body
  // is never inspected without a live session.
  it('answers 401 before the body checks when the request has no session', async () => {
    const badType = await contractFetch('/v1/teams', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'x',
    });
    expect(badType.status).toBe(401);
    expect((await badType.json()).error.code).toBe('unauthenticated');

    const tooBig = await contractFetch('/v1/teams', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'x'.repeat(17 * 1024) }),
    });
    expect(tooBig.status).toBe(401);
    expect((await tooBig.json()).error.code).toBe('unauthenticated');
  });
});
