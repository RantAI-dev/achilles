import { describe, expect, it } from 'bun:test';
import { createFetchTransport } from '../http';
import { createAppRuntime } from '../runtime';
import { API_ONLY, envelope } from '../../auth/__tests__/fakeServer';
import { fetchAllPages } from '../clients/pages';
import {
  deactivateUser,
  inviteUser,
  issuePasswordReset,
  listAdminUsers,
  reactivateUser,
  setUserManager,
} from '../clients/adminUsers';
import {
  addTeamMember,
  createTeam,
  deleteTeam,
  getTeam,
  listTeamMembers,
  listTeams,
  removeTeamMember,
  updateTeam,
} from '../clients/teams';
import {
  acceptExternalContact,
  blockExternalContact,
  deleteExternalContact,
  getDirectoryEntry,
  listDirectory,
  listExternalContacts,
  requestExternalContact,
} from '../clients/contacts';
import { createEvent } from '../clients/calendar';

function mockTransport(routes: Record<string, (body: unknown) => Response>) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const transport = createFetchTransport({
    baseUrl: '',
    fetch: async (input, init) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path: input, body });
      const handler = routes[`${method} ${input}`];
      return handler ? handler(body) : envelope(404, 'not_found');
    },
  });
  return { transport, calls };
}

describe('fetchAllPages', () => {
  it('follows nextCursor with encoded cursor until null', async () => {
    const { transport, calls } = mockTransport({
      'GET /v1/items?limit=200': () => Response.json({ data: [1, 2], nextCursor: 'c 1/2' }),
      'GET /v1/items?limit=200&cursor=c%201%2F2': () => Response.json({ data: [3], nextCursor: null }),
    });
    const result = await fetchAllPages<number>(transport, '/v1/items');
    expect(result).toEqual([1, 2, 3]);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /v1/items?limit=200',
      'GET /v1/items?limit=200&cursor=c%201%2F2',
    ]);
  });
});

describe('adminUsers client', () => {
  const user = {
    id: 'u1',
    email: 'a@example.test',
    displayName: 'Ada',
    role: 'member' as const,
    status: 'active' as const,
    managerId: null,
    createdAt: '2026-11-11T08:30:00.000Z',
  };

  it('calls every /v1/admin/users endpoint with expected method, path and body', async () => {
    const { transport, calls } = mockTransport({
      'GET /v1/admin/users?limit=200': () => Response.json({ data: [user], nextCursor: null }),
      'POST /v1/admin/users/invites': () => Response.json({ ...user, status: 'invited' }, { status: 201 }),
      'PATCH /v1/admin/users/u1': () => Response.json({ ...user, managerId: 'u2' }),
      'POST /v1/admin/users/u1/deactivate': () => Response.json({ ...user, status: 'deactivated' }),
      'POST /v1/admin/users/u1/reactivate': () => Response.json(user),
      'POST /v1/admin/users/u1/password-reset': () => new Response(null, { status: 204 }),
    });

    expect(await listAdminUsers(transport)).toEqual([user]);
    expect((await inviteUser(transport, { email: 'a@example.test', displayName: 'Ada', role: 'member' })).status).toBe('invited');
    expect((await setUserManager(transport, 'u1', { managerId: 'u2' })).managerId).toBe('u2');
    expect((await deactivateUser(transport, 'u1')).status).toBe('deactivated');
    expect((await reactivateUser(transport, 'u1')).status).toBe('active');
    await issuePasswordReset(transport, 'u1');

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /v1/admin/users?limit=200',
      'POST /v1/admin/users/invites',
      'PATCH /v1/admin/users/u1',
      'POST /v1/admin/users/u1/deactivate',
      'POST /v1/admin/users/u1/reactivate',
      'POST /v1/admin/users/u1/password-reset',
    ]);
  });
});

describe('teams client', () => {
  const team = {
    id: 't1',
    handle: 'eng',
    name: 'Engineering',
    description: 'Builds things',
    leadId: 'u1',
    autoSpace: false,
    defaultSpaceId: null,
    memberCount: 1,
    createdAt: '2026-11-11T08:30:00.000Z',
    updatedAt: '2026-11-11T08:30:00.000Z',
  };
  const member = {
    userId: 'u2',
    displayName: 'Grace',
    email: 'grace@example.test',
    isLead: false,
    addedAt: '2026-11-11T08:30:00.000Z',
  };

  it('calls every /v1/teams endpoint with expected method, path and body', async () => {
    const { transport, calls } = mockTransport({
      'GET /v1/teams?limit=200': () => Response.json({ data: [team], nextCursor: null }),
      'POST /v1/teams': () => Response.json(team, { status: 201 }),
      'GET /v1/teams/t1': () => Response.json(team),
      'PATCH /v1/teams/t1': () => Response.json({ ...team, name: 'Core' }),
      'DELETE /v1/teams/t1': () => new Response(null, { status: 204 }),
      'GET /v1/teams/t1/members?limit=200': () => Response.json({ data: [member], nextCursor: null }),
      'POST /v1/teams/t1/members': () => Response.json(member, { status: 201 }),
      'DELETE /v1/teams/t1/members/u2': () => new Response(null, { status: 204 }),
    });

    expect(await listTeams(transport)).toEqual([team]);
    expect(await createTeam(transport, { name: 'Engineering', handle: 'eng', leadId: 'u1' })).toEqual(team);
    expect(await getTeam(transport, 't1')).toEqual(team);
    expect((await updateTeam(transport, 't1', { name: 'Core' })).name).toBe('Core');
    await deleteTeam(transport, 't1');
    expect(await listTeamMembers(transport, 't1')).toEqual([member]);
    expect(await addTeamMember(transport, 't1', { userId: 'u2' })).toEqual(member);
    await removeTeamMember(transport, 't1', 'u2');

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /v1/teams?limit=200',
      'POST /v1/teams',
      'GET /v1/teams/t1',
      'PATCH /v1/teams/t1',
      'DELETE /v1/teams/t1',
      'GET /v1/teams/t1/members?limit=200',
      'POST /v1/teams/t1/members',
      'DELETE /v1/teams/t1/members/u2',
    ]);
  });
});

describe('contacts client', () => {
  const entry = {
    id: 'u1',
    displayName: 'Ada',
    email: 'ada@example.test',
    role: 'owner' as const,
    managerId: null,
    teamIds: ['t1'],
  };
  const external = {
    id: 'c1',
    direction: 'incoming' as const,
    status: 'pending' as const,
    email: 'ext@northwind.test',
    contact: null,
    createdAt: '2026-11-11T08:30:00.000Z',
    updatedAt: '2026-11-11T08:30:00.000Z',
  };

  it('calls every /v1/contacts endpoint with expected method, path and body', async () => {
    const { transport, calls } = mockTransport({
      'GET /v1/contacts/directory?limit=200': () => Response.json({ data: [entry], nextCursor: null }),
      'GET /v1/contacts/directory/u1': () => Response.json(entry),
      'GET /v1/contacts/external?limit=200': () => Response.json({ data: [external], nextCursor: null }),
      'POST /v1/contacts/external': () => Response.json(external, { status: 202 }),
      'POST /v1/contacts/external/c1/accept': () => Response.json({ ...external, status: 'accepted' }),
      'POST /v1/contacts/external/c1/block': () => Response.json({ ...external, status: 'blocked' }),
      'DELETE /v1/contacts/external/c1': () => new Response(null, { status: 204 }),
    });

    expect(await listDirectory(transport)).toEqual([entry]);
    expect(await getDirectoryEntry(transport, 'u1')).toEqual(entry);
    expect(await listExternalContacts(transport)).toEqual([external]);
    expect(await requestExternalContact(transport, { email: 'ext@northwind.test' })).toEqual(external);
    expect((await acceptExternalContact(transport, 'c1')).status).toBe('accepted');
    expect((await blockExternalContact(transport, 'c1')).status).toBe('blocked');
    await deleteExternalContact(transport, 'c1');

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /v1/contacts/directory?limit=200',
      'GET /v1/contacts/directory/u1',
      'GET /v1/contacts/external?limit=200',
      'POST /v1/contacts/external',
      'POST /v1/contacts/external/c1/accept',
      'POST /v1/contacts/external/c1/block',
      'DELETE /v1/contacts/external/c1',
    ]);
  });
});

describe('create clients send the Idempotency-Key header only when given one', () => {
  function headerTransport() {
    const seen: { path: string; key: string | null }[] = [];
    const transport = createFetchTransport({
      baseUrl: '',
      fetch: async (input, init) => {
        seen.push({ path: input, key: new Headers(init?.headers).get('idempotency-key') });
        return Response.json({ id: 'created-1' }, { status: 201 });
      },
    });
    return { transport, seen };
  }

  it('createEvent sends the key when provided and omits it when absent', async () => {
    const { transport, seen } = headerTransport();
    await createEvent(transport, { title: 'Sync' }, 'form-key-1');
    await createEvent(transport, { title: 'Sync' });
    expect(seen).toEqual([
      { path: '/v1/calendar/events', key: 'form-key-1' },
      { path: '/v1/calendar/events', key: null },
    ]);
  });

  it('createTeam sends the key when provided and omits it when absent', async () => {
    const { transport, seen } = headerTransport();
    await createTeam(transport, { name: 'Eng', handle: 'eng', leadId: 'u1' }, 'form-key-2');
    await createTeam(transport, { name: 'Eng', handle: 'eng', leadId: 'u1' });
    expect(seen).toEqual([
      { path: '/v1/teams', key: 'form-key-2' },
      { path: '/v1/teams', key: null },
    ]);
  });
});

describe('AppRuntime.setCapabilities expansion', () => {
  it('expands admin into admin.users and admin.teams when routing', () => {
    const runtime = createAppRuntime(API_ONLY, null, {
      fetch: async () => envelope(404, 'not_found'),
    });
    runtime.setCapabilities(['admin', 'contacts']);
    expect(runtime.route('admin')).toBe('api');
    expect(runtime.route('admin.users')).toBe('api');
    expect(runtime.route('admin.teams')).toBe('api');
    expect(runtime.route('contacts')).toBe('api');
    expect(runtime.route('admin.dlp')).toBe('hidden');
  });
});
