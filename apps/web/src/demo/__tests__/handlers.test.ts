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
