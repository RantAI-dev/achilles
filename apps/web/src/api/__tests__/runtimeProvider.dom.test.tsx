import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { AccessProvider } from '../AccessProvider';
import { RuntimeProvider, useRuntimeActions, useSessionEpoch } from '../RuntimeProvider';
import { API_ONLY, scriptedRuntime, tick } from '../../auth/__tests__/fakeServer';
import {
  useAdminUsers,
  useDeactivateUser,
  useInviteUser,
  useIssuePasswordReset,
  useReactivateUser,
  useSetUserManager,
} from '../queries/useAdminUsers';
import {
  useAddTeamMember,
  useCreateTeam,
  useDeleteTeam,
  useRemoveTeamMember,
  useTeamMembers,
  useTeams,
  useUpdateTeam,
} from '../queries/useTeams';
import {
  useAcceptExternalContact,
  useBlockExternalContact,
  useDirectory,
  useExternalContacts,
  useRemoveExternalContact,
  useRequestExternalContact,
} from '../queries/useContacts';
import { directoryQueryClient, dirKeys } from '../queries/queryKeys';
import { useCalendarEvents } from '../queries/useCalendar';
import { useMeetingsList } from '../queries/useMeetings';
import { resetAllStores } from '../../store/resetRegistry';

const AT = '2026-11-11T08:30:00.000Z';

afterEach(async () => {
  resetAllStores();
  await tick(10);
});

describe('RuntimeProvider epoch and actions', () => {
  it('increments sessionEpoch after calling setActingUser and resetDemo', async () => {
    const calls: string[] = [];
    const { runtime } = scriptedRuntime({});
    const wrappedRuntime = {
      router: runtime.router,
      setActingUser: (id: string) => calls.push(`act:${id}`),
      resetDemo: () => calls.push('reset'),
    };

    let actions!: ReturnType<typeof useRuntimeActions>;
    function Probe() {
      const epoch = useSessionEpoch();
      actions = useRuntimeActions();
      return <span data-testid="epoch">{epoch}</span>;
    }

    render(
      <RuntimeProvider runtime={wrappedRuntime}>
        <Probe />
      </RuntimeProvider>
    );

    expect(screen.getByTestId('epoch').textContent).toBe('0');
    act(() => actions.setActingUser('u-2'));
    expect(screen.getByTestId('epoch').textContent).toBe('1');
    act(() => actions.resetDemo());
    expect(screen.getByTestId('epoch').textContent).toBe('2');
    expect(calls).toEqual(['act:u-2', 'reset']);
  });
});

describe('React Query directory hooks', () => {
  it('works without a QueryClientProvider using the fallback client and clears on store reset', async () => {
    const { runtime } = scriptedRuntime(
      {
        'GET /v1/contacts/directory?limit=200': () =>
          Response.json({
            data: [{ id: 'u1', displayName: 'Ada', email: 'ada@example.test', role: 'owner', managerId: null, teamIds: [] }],
            nextCursor: null,
          }),
      },
      { migrated: ['contacts'] }
    );
    runtime.setCapabilities(['contacts']);

    function Probe() {
      const q = useDirectory();
      return <div data-testid="dir">{q.data?.map((u) => u.displayName).join(',') ?? 'loading'}</div>;
    }

    render(
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={['contacts']} migrated={['contacts']}>
          <Probe />
        </AccessProvider>
      </RuntimeProvider>
    );

    await waitFor(() => expect(screen.getByTestId('dir').textContent).toBe('Ada'));
    expect(directoryQueryClient.getQueryData(dirKeys.directory(0))).toBeDefined();
    resetAllStores();
    expect(directoryQueryClient.getQueryData(dirKeys.directory(0))).toBeUndefined();
  });

  it('starts fresh queries under the new epoch when persona switches', async () => {
    let acting = 'u1';
    const { runtime, calls } = scriptedRuntime(
      {
        'GET /v1/contacts/directory?limit=200': () =>
          Response.json({
            data: [{ id: acting, displayName: `User-${acting}`, email: `${acting}@example.test`, role: 'member', managerId: null, teamIds: [] }],
            nextCursor: null,
          }),
      },
      { migrated: ['contacts'] }
    );
    runtime.setCapabilities(['contacts']);
    const wrapped = {
      router: runtime.router,
      setActingUser: (id: string) => {
        acting = id;
      },
      resetDemo: () => {},
    };

    let actions!: ReturnType<typeof useRuntimeActions>;
    function Probe() {
      actions = useRuntimeActions();
      const q = useDirectory();
      return <div data-testid="name">{q.data?.[0]?.displayName ?? ''}</div>;
    }

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <RuntimeProvider runtime={wrapped}>
          <AccessProvider config={API_ONLY} capabilities={['contacts']} migrated={['contacts']}>
            <Probe />
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );

    await waitFor(() => expect(screen.getByTestId('name').textContent).toBe('User-u1'));
    act(() => actions.setActingUser('u2'));
    await waitFor(() => expect(screen.getByTestId('name').textContent).toBe('User-u2'));
    expect(calls.filter((c) => c.key === 'GET /v1/contacts/directory?limit=200').length).toBe(2);
  });

  it('invalidates affected queries after admin, team and external contact mutations', async () => {
    const user = { id: 'u1', email: 'a@example.test', displayName: 'Ada', role: 'member' as const, status: 'active' as const, managerId: null, createdAt: AT };
    const team = { id: 't1', handle: 'eng', name: 'Eng', description: '', leadId: 'u1', autoSpace: false, defaultSpaceId: null, memberCount: 1, createdAt: AT, updatedAt: AT };
    const member = { userId: 'u2', displayName: 'Grace', email: 'g@example.test', isLead: false, addedAt: AT };
    const acceptedExt = { id: 'c1', direction: 'outgoing' as const, status: 'accepted' as const, email: 'acc@ext.test', contact: null, createdAt: AT, updatedAt: AT };
    const pendingExt = { id: 'c2', direction: 'incoming' as const, status: 'pending' as const, email: 'pen@ext.test', contact: null, createdAt: AT, updatedAt: AT };

    const { runtime, calls } = scriptedRuntime(
      {
        'GET /v1/admin/users?limit=200': () => Response.json({ data: [user], nextCursor: null }),
        'POST /v1/admin/users/invites': () => Response.json({ ...user, id: 'u3', status: 'invited' }, { status: 201 }),
        'POST /v1/admin/users/u1/deactivate': () => Response.json({ ...user, status: 'deactivated' }),
        'POST /v1/admin/users/u1/reactivate': () => Response.json(user),
        'POST /v1/admin/users/u1/password-reset': () => new Response(null, { status: 204 }),
        'PATCH /v1/admin/users/u1': () => Response.json({ ...user, managerId: 'u2' }),
        'GET /v1/contacts/directory?limit=200': () => Response.json({ data: [{ id: 'u1', displayName: 'Ada', email: 'a@example.test', role: 'member', managerId: null, teamIds: [] }], nextCursor: null }),
        'GET /v1/teams?limit=200': () => Response.json({ data: [team], nextCursor: null }),
        'GET /v1/teams/t1/members?limit=200': () => Response.json({ data: [member], nextCursor: null }),
        'POST /v1/teams': () => Response.json(team, { status: 201 }),
        'PATCH /v1/teams/t1': () => Response.json(team),
        'DELETE /v1/teams/t1': () => new Response(null, { status: 204 }),
        'POST /v1/teams/t1/members': () => Response.json(member, { status: 201 }),
        'DELETE /v1/teams/t1/members/u2': () => new Response(null, { status: 204 }),
        'GET /v1/contacts/external?limit=200': () => Response.json({ data: [acceptedExt, pendingExt], nextCursor: null }),
        'POST /v1/contacts/external': () => Response.json(pendingExt, { status: 202 }),
        'POST /v1/contacts/external/c2/accept': () => Response.json({ ...pendingExt, status: 'accepted' }),
        'POST /v1/contacts/external/c1/block': () => Response.json({ ...acceptedExt, status: 'blocked' }),
        'DELETE /v1/contacts/external/c1': () => new Response(null, { status: 204 }),
      },
      { migrated: ['admin', 'admin.users', 'admin.teams', 'teams', 'contacts'] }
    );
    runtime.setCapabilities(['admin', 'contacts']);

    let hooks!: {
      invite: ReturnType<typeof useInviteUser>;
      deactivate: ReturnType<typeof useDeactivateUser>;
      reactivate: ReturnType<typeof useReactivateUser>;
      resetPw: ReturnType<typeof useIssuePasswordReset>;
      setMgr: ReturnType<typeof useSetUserManager>;
      createTeam: ReturnType<typeof useCreateTeam>;
      updateTeam: ReturnType<typeof useUpdateTeam>;
      deleteTeam: ReturnType<typeof useDeleteTeam>;
      addMember: ReturnType<typeof useAddTeamMember>;
      removeMember: ReturnType<typeof useRemoveTeamMember>;
      reqExt: ReturnType<typeof useRequestExternalContact>;
      accExt: ReturnType<typeof useAcceptExternalContact>;
      blkExt: ReturnType<typeof useBlockExternalContact>;
      remExt: ReturnType<typeof useRemoveExternalContact>;
      acceptedCount: number;
    };

    function Probe() {
      const users = useAdminUsers();
      const dir = useDirectory();
      const teams = useTeams();
      const members = useTeamMembers('t1');
      const extAccepted = useExternalContacts({ status: 'accepted' });
      hooks = {
        invite: useInviteUser(),
        deactivate: useDeactivateUser(),
        reactivate: useReactivateUser(),
        resetPw: useIssuePasswordReset(),
        setMgr: useSetUserManager(),
        createTeam: useCreateTeam(),
        updateTeam: useUpdateTeam(),
        deleteTeam: useDeleteTeam(),
        addMember: useAddTeamMember(),
        removeMember: useRemoveTeamMember(),
        reqExt: useRequestExternalContact(),
        accExt: useAcceptExternalContact(),
        blkExt: useBlockExternalContact(),
        remExt: useRemoveExternalContact(),
        acceptedCount: extAccepted.data?.length ?? 0,
      };
      return (
        <div data-testid="ready">
          {users.isSuccess && dir.isSuccess && teams.isSuccess && members.isSuccess && extAccepted.isSuccess ? 'ok' : 'wait'}
        </div>
      );
    }

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['admin', 'contacts']} migrated={['admin', 'admin.users', 'admin.teams', 'teams', 'contacts']}>
            <Probe />
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );

    await waitFor(() => expect(screen.getByTestId('ready').textContent).toBe('ok'));
    expect(hooks.acceptedCount).toBe(1);

    const countCalls = (key: string) => calls.filter((c) => c.key === key).length;

    await act(async () => {
      await hooks.invite.mutateAsync({ email: 'k@example.test', displayName: 'K', role: 'member' });
      await hooks.deactivate.mutateAsync('u1');
      await hooks.reactivate.mutateAsync('u1');
      await hooks.resetPw.mutateAsync('u1');
      await hooks.setMgr.mutateAsync({ userId: 'u1', managerId: 'u2' });
    });
    expect(countCalls('GET /v1/admin/users?limit=200')).toBeGreaterThanOrEqual(2);
    expect(countCalls('GET /v1/contacts/directory?limit=200')).toBeGreaterThanOrEqual(2);

    const dirBeforeTeams = countCalls('GET /v1/contacts/directory?limit=200');
    await act(async () => {
      await hooks.createTeam.mutateAsync({ name: 'Eng', handle: 'eng', leadId: 'u1' });
      await hooks.updateTeam.mutateAsync({ teamId: 't1', patch: { name: 'Eng 2' } });
      await hooks.addMember.mutateAsync({ teamId: 't1', userId: 'u2' });
      await hooks.removeMember.mutateAsync({ teamId: 't1', userId: 'u2' });
      await hooks.deleteTeam.mutateAsync('t1');
    });
    expect(countCalls('GET /v1/teams?limit=200')).toBeGreaterThanOrEqual(2);
    expect(countCalls('GET /v1/teams/t1/members?limit=200')).toBeGreaterThanOrEqual(2);
    expect(countCalls('GET /v1/contacts/directory?limit=200')).toBeGreaterThan(dirBeforeTeams);

    await act(async () => {
      await hooks.reqExt.mutateAsync({ email: 'pen@ext.test' });
      await hooks.accExt.mutateAsync('c2');
      await hooks.blkExt.mutateAsync('c1');
      await hooks.remExt.mutateAsync('c1');
    });
    expect(countCalls('GET /v1/contacts/external?limit=200')).toBeGreaterThanOrEqual(2);
  });

  it('refreshes the calendar and meetings reads on their own clients when a team is deleted', async () => {
    const team = { id: 't1', handle: 'eng', name: 'Eng', description: '', leadId: 'u1', autoSpace: false, defaultSpaceId: null, memberCount: 1, createdAt: AT, updatedAt: AT };
    const eventsKey =
      'GET /v1/calendar/events?fromAt=2026-12-06T00%3A00%3A00.000Z&toAt=2026-12-13T00%3A00%3A00.000Z&limit=200';
    const { runtime, calls } = scriptedRuntime(
      {
        'GET /v1/teams?limit=200': () => Response.json({ data: [team], nextCursor: null }),
        'DELETE /v1/teams/t1': () => new Response(null, { status: 204 }),
        [eventsKey]: () => Response.json({ data: [], nextCursor: null }),
        'GET /v1/meetings?limit=100': () => Response.json({ data: [], nextCursor: null }),
      },
      { migrated: ['admin.teams', 'teams', 'contacts', 'calendar', 'meetings'] }
    );
    runtime.setCapabilities(['admin', 'contacts', 'calendar', 'meetings']);

    let deleteTeamHook!: ReturnType<typeof useDeleteTeam>;
    function Probe() {
      const teams = useTeams();
      const events = useCalendarEvents({ fromAt: '2026-12-06T00:00:00.000Z', toAt: '2026-12-13T00:00:00.000Z' });
      const meetings = useMeetingsList();
      deleteTeamHook = useDeleteTeam();
      return (
        <div data-testid="ready">{teams.isSuccess && events.isSuccess && meetings.isSuccess ? 'ok' : 'wait'}</div>
      );
    }

    // No QueryClientProvider: each module's reads sit on its own fallback client, so a refresh
    // sent to the directory client would leave the calendar and meetings probes stale.
    render(
      <RuntimeProvider runtime={runtime}>
        <AccessProvider
          config={API_ONLY}
          capabilities={['admin', 'contacts', 'calendar', 'meetings']}
          migrated={['admin.teams', 'teams', 'contacts', 'calendar', 'meetings']}
        >
          <Probe />
        </AccessProvider>
      </RuntimeProvider>
    );

    await waitFor(() => expect(screen.getByTestId('ready').textContent).toBe('ok'));
    const countCalls = (key: string) => calls.filter((c) => c.key === key).length;
    expect(countCalls('GET /v1/teams?limit=200')).toBe(1);
    expect(countCalls(eventsKey)).toBe(1);
    expect(countCalls('GET /v1/meetings?limit=100')).toBe(1);

    await act(async () => {
      await deleteTeamHook.mutateAsync('t1');
    });

    await waitFor(() => expect(countCalls('GET /v1/teams?limit=200')).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(countCalls(eventsKey)).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(countCalls('GET /v1/meetings?limit=100')).toBeGreaterThanOrEqual(2));
  });
});
