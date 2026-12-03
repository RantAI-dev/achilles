import { describe, expect, it } from 'bun:test';
import externalFixture from '../fixtures/external.json';
import orgFixture from '../fixtures/org.json';
import teamsFixture from '../fixtures/teams.json';
import usersFixture from '../fixtures/users.json';
import { createDemoFetch } from '../transport';

const OWNER = usersFixture[0];
const ADMIN = usersFixture.find((u) => u.orgRole === 'admin')!;
const MEMBER = usersFixture.find((u) => u.orgRole === 'member')!;
const GUEST = usersFixture.find((u) => u.orgRole === 'guest')!;

describe('demo store fixture seeding and persona switching', () => {
  it('seeds users, teams, second org and accepted external contact from fixtures', async () => {
    const fetch = createDemoFetch({ capabilities: ['admin', 'contacts'] });

    const dirRes = await fetch('/v1/contacts/directory?limit=200');
    expect(dirRes.status).toBe(200);
    const dir = (await dirRes.json()) as { data: { id: string; teamIds: string[] }[] };
    expect(dir.data.map((u) => u.id).sort()).toEqual(usersFixture.map((u) => u.id).sort());

    const teamsRes = await fetch('/v1/teams?limit=200');
    expect(teamsRes.status).toBe(200);
    const teams = (await teamsRes.json()) as { data: { id: string; defaultSpaceId: string | null }[] };
    expect(teams.data.map((t) => t.id).sort()).toEqual(teamsFixture.map((t) => t.id).sort());
    const eng = teams.data.find((t) => t.id === 'abba459e-8f2d-5ac3-900c-5b961a21b6ff');
    expect(eng?.defaultSpaceId).toBe('00637132-63b1-519f-89a2-5521e22275b6');

    const extRes = await fetch('/v1/contacts/external?limit=200');
    expect(extRes.status).toBe(200);
    const ext = (await extRes.json()) as {
      data: {
        id: string;
        direction: string;
        status: string;
        contact: { userId: string; organizationName: string } | null;
      }[];
    };
    expect(ext.data).toHaveLength(1);
    expect(ext.data[0]).toMatchObject({
      id: externalFixture.contacts[0].requesterRowId,
      direction: 'outgoing',
      status: 'accepted',
      contact: {
        userId: externalFixture.users[0].id,
        organizationName: externalFixture.organizations[0].name,
      },
    });
  });

  it('allows the seeded second-org user from external.json to sign in and see incoming contact', async () => {
    const fetch = createDemoFetch();
    const sam = externalFixture.users[0];
    const loginRes = await fetch('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: sam.email, password: 'anything' }),
    });
    expect(loginRes.status).toBe(200);
    const me = (await loginRes.json()) as { organization: { id: string; name: string } };
    expect(me.organization).toMatchObject({
      id: externalFixture.organizations[0].id,
      name: externalFixture.organizations[0].name,
    });

    const extRes = await fetch('/v1/contacts/external?limit=200');
    expect(extRes.status).toBe(200);
    const ext = (await extRes.json()) as {
      data: { id: string; direction: string; status: string; contact: { userId: string; organizationName: string } }[];
    };
    expect(ext.data).toHaveLength(1);
    expect(ext.data[0]).toMatchObject({
      id: externalFixture.contacts[0].recipientRowId,
      direction: 'incoming',
      status: 'accepted',
      contact: {
        userId: OWNER.id,
        organizationName: orgFixture.name,
      },
    });
  });

  it('enforces acting user permissions across admin, teams and contacts and restores state on reset()', async () => {
    const fetch = createDemoFetch();

    fetch.setActingUser(GUEST.id);
    expect((await fetch('/v1/admin/users')).status).toBe(403);
    expect((await fetch('/v1/teams')).status).toBe(403);
    expect((await fetch('/v1/contacts/external')).status).toBe(403);
    const guestDir = (await (await fetch('/v1/contacts/directory')).json()) as { data: { id: string }[] };
    expect(guestDir.data.map((d) => d.id)).toEqual([GUEST.id]);

    fetch.setActingUser(ADMIN.id);
    expect((await fetch('/v1/admin/users')).status).toBe(200);
    expect(
      (await fetch(`/v1/admin/users/${OWNER.id}/deactivate`, { method: 'POST' })).status
    ).toBe(403);
    expect(
      (await fetch(`/v1/admin/users/${MEMBER.id}/deactivate`, { method: 'POST' })).status
    ).toBe(200);

    // Delete a seeded team and remove the seeded external contact, then reset.
    fetch.setActingUser(OWNER.id);
    expect((await fetch(`/v1/teams/${teamsFixture[0].id}`, { method: 'DELETE' })).status).toBe(204);
    expect(
      (await fetch(`/v1/contacts/external/${externalFixture.contacts[0].requesterRowId}`, { method: 'DELETE' })).status
    ).toBe(204);

    fetch.reset();
    const teamsAfter = (await (await fetch('/v1/teams')).json()) as { data: unknown[] };
    expect(teamsAfter.data).toHaveLength(teamsFixture.length);
    const extAfter = (await (await fetch('/v1/contacts/external')).json()) as { data: unknown[] };
    expect(extAfter.data).toHaveLength(1);
    const adminUsersAfter = (await (await fetch('/v1/admin/users')).json()) as {
      data: { id: string; status: string }[];
    };
    expect(adminUsersAfter.data.find((u) => u.id === MEMBER.id)?.status).toBe('active');
  });
});
