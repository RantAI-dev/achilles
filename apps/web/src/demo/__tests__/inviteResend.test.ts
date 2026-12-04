import { describe, expect, it } from 'bun:test';
import usersFixture from '../fixtures/users.json';
import { CONTRACT_PASSWORD, DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const OWNER = usersFixture[0];
const ADMIN = usersFixture.find((u) => u.orgRole === 'admin')!;
const MEMBER = usersFixture.find((u) => u.orgRole === 'member')!;

async function postJson(
  fetchFn: ReturnType<typeof createDemoFetchWithStore>,
  path: string,
  body?: unknown
): Promise<Response> {
  if (body === undefined) {
    return fetchFn(path, { method: 'POST' });
  }
  return fetchFn(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('demo invite resend handler', () => {
  it('replaces earlier invite tokens, audits member.invite_resent, and leaves new link working', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['admin'] });

    const invitedRes = await postJson(fetchFn, '/v1/admin/users/invites', {
      email: 'newbie@example.test',
      displayName: 'Newbie',
      role: 'member',
    });
    expect(invitedRes.status).toBe(201);
    const invited = (await invitedRes.json()) as { id: string; status: string };
    expect(invited.status).toBe('invited');

    const firstToken = store.authTokens.find((t) => t.userId === invited.id && t.kind === 'invite' && t.consumedAt === null)?.token;
    expect(firstToken).toBeDefined();

    const resendRes = await postJson(fetchFn, `/v1/admin/users/${invited.id}/resend-invite`);
    expect(resendRes.status).toBe(204);
    expect(await resendRes.text()).toBe('');

    const oldRec = store.authTokens.find((t) => t.token === firstToken);
    expect(oldRec?.consumedAt).not.toBeNull();

    const activeTokens = store.authTokens.filter(
      (t) => t.userId === invited.id && t.kind === 'invite' && t.consumedAt === null
    );
    expect(activeTokens).toHaveLength(1);
    expect(activeTokens[0].token).not.toBe(firstToken);

    expect(store.auditLogs.some((a) => a.action === 'member.invite_resent' && a.objectId === invited.id)).toBe(true);

    const failOld = await postJson(fetchFn, '/v1/auth/invites/accept', {
      token: firstToken,
      password: CONTRACT_PASSWORD,
    });
    expect(failOld.status).toBe(400);

    const okNew = await postJson(fetchFn, '/v1/auth/invites/accept', {
      token: activeTokens[0].token,
      password: CONTRACT_PASSWORD,
    });
    expect(okNew.status).toBe(200);
  });

  it('enforces 3 resends per target user per 15-minute window and resets on store.reset()', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['admin'] });

    const resA = await postJson(fetchFn, '/v1/admin/users/invites', {
      email: 'a@example.test',
      displayName: 'User A',
      role: 'member',
    });
    const userA = (await resA.json()) as { id: string };

    const resB = await postJson(fetchFn, '/v1/admin/users/invites', {
      email: 'b@example.test',
      displayName: 'User B',
      role: 'guest',
    });
    const userB = (await resB.json()) as { id: string };

    for (let i = 0; i < 3; i += 1) {
      expect((await postJson(fetchFn, `/v1/admin/users/${userA.id}/resend-invite`)).status).toBe(204);
    }

    const fourth = await postJson(fetchFn, `/v1/admin/users/${userA.id}/resend-invite`);
    expect(fourth.status).toBe(429);
    const retryAfter = Number(fourth.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(900);
    const errBody = (await fourth.json()) as { error: { code: string } };
    expect(errBody.error.code).toBe('rate_limited');
    expect(store.auditLogs.filter((a) => a.action === 'member.invite_resent' && a.objectId === userA.id)).toHaveLength(3);

    // Another invited user is unaffected.
    expect((await postJson(fetchFn, `/v1/admin/users/${userB.id}/resend-invite`)).status).toBe(204);

    // Reset clears limiter state.
    fetchFn.reset();
    expect(store.inviteResendWindows.size).toBe(0);
  });

  it('matches server error codes and check order', async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['admin'] });

    const invitedRes = await postJson(fetchFn, '/v1/admin/users/invites', {
      email: 'pending@example.test',
      displayName: 'Pending',
      role: 'admin',
    });
    const invitedAdmin = (await invitedRes.json()) as { id: string };

    // Malformed userId before role check.
    fetchFn.setActingUser(MEMBER.id);
    const badId = await postJson(fetchFn, '/v1/admin/users/not-a-uuid/resend-invite');
    expect(badId.status).toBe(400);

    // Member is forbidden.
    const memberTry = await postJson(fetchFn, `/v1/admin/users/${invitedAdmin.id}/resend-invite`);
    expect(memberTry.status).toBe(403);

    // Admin cannot target invited admin.
    fetchFn.setActingUser(ADMIN.id);
    const adminTry = await postJson(fetchFn, `/v1/admin/users/${invitedAdmin.id}/resend-invite`);
    expect(adminTry.status).toBe(403);

    // Owner targeting active user -> 409 invite_not_pending.
    fetchFn.setActingUser(OWNER.id);
    const activeTry = await postJson(fetchFn, `/v1/admin/users/${MEMBER.id}/resend-invite`);
    expect(activeTry.status).toBe(409);
    expect(((await activeTry.json()) as { error: { code: string } }).error.code).toBe('invite_not_pending');
  });
});
