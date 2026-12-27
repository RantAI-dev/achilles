import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, waitFor } from '@testing-library/react';
import { AccessProvider } from '../../api/AccessProvider';
import { RuntimeProvider, useSessionEpoch } from '../../api/RuntimeProvider';
import { API_ONLY, scriptedRuntime, tick } from '../../auth/__tests__/fakeServer';
import type { WorkspaceDataSource, WorkspaceSnapshot } from '../../data/dataSource';
import { clearPersistedWorkspace, savePersistedWorkspace } from '../../data/persistence';
import { seedWorkspaceDataSource } from '../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../AchillesContext';
import { DirectorySyncBridge } from '../DirectorySyncBridge';
import { resetAllStores } from '../resetRegistry';

const AT = '2026-11-11T08:30:00.000Z';

function makeSnapshot(): WorkspaceSnapshot {
  const base = seedWorkspaceDataSource.loadInitialSnapshot();
  const teamToKeep = { ...base.teams[0], id: 'team-keep' };
  const teamToDrop = { ...base.teams[0], id: 'team-drop', name: 'Dropped', handle: 'dropped' };
  const projects = base.projects.map((p, idx) => (idx === 0 ? { ...p, ownerTeamId: 'team-drop' } : p));
  return { ...base, teams: [teamToKeep, teamToDrop], projects };
}

afterEach(async () => {
  clearPersistedWorkspace();
  resetAllStores();
  await tick(10);
});

describe('DirectorySyncBridge and AchillesProvider integration', () => {
  it('merges directory and teams, and cleans up projects of vanished teams', async () => {
    const snap = makeSnapshot();
    const dataSource: WorkspaceDataSource = {
      id: 'test-sync-1',
      mode: 'api',
      loadInitialSnapshot: () => snap,
    };
    const { runtime } = scriptedRuntime(
      {
        'GET /v1/contacts/directory?limit=200': () =>
          Response.json({
            data: [
              { id: snap.users[0].id, displayName: 'Updated Owner', email: 'owner@new.test', role: 'owner', managerId: null, teamIds: ['team-keep'] },
              { id: 'u-new', displayName: 'New Person', email: 'new@new.test', role: 'member', managerId: snap.users[0].id, teamIds: ['team-keep'] },
            ],
            nextCursor: null,
          }),
        'GET /v1/teams?limit=200': () =>
          Response.json({
            data: [
              { id: 'team-keep', handle: 'keep', name: 'Keep Team', description: 'kept', leadId: snap.users[0].id, autoSpace: false, defaultSpaceId: null, memberCount: 2, createdAt: AT, updatedAt: AT },
            ],
            nextCursor: null,
          }),
      },
      { migrated: ['contacts'] }
    );
    runtime.setCapabilities(['contacts']);

    let ctx!: ReturnType<typeof useAchilles>;
    function Probe() {
      ctx = useAchilles();
      return null;
    }

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['contacts']} migrated={['contacts']}>
            <AchillesProvider dataSource={dataSource}>
              <DirectorySyncBridge />
              <Probe />
            </AchillesProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );

    await waitFor(() => expect(ctx.teams.map((t) => t.id)).toEqual(['team-keep']));
    expect(ctx.users.find((u) => u.id === snap.users[0].id)?.name).toBe('Updated Owner');
    expect(ctx.users.find((u) => u.id === 'u-new')?.name).toBe('New Person');
    expect(ctx.teams[0].memberIds).toEqual([snap.users[0].id, 'u-new']);
    expect(ctx.projects[0].ownerTeamId).toBeUndefined();
    // Spaces live on the server; the context carries none for the directory sync to clean.
    expect(ctx.spaces).toEqual([]);

    act(() => ctx.setTeamDefaultSpace('team-keep', 'space-99'));
    expect(ctx.teams[0].defaultSpaceId).toBe('space-99');
    act(() => ctx.setTeamDefaultSpace('team-keep', null));
    expect(ctx.teams[0].defaultSpaceId).toBeUndefined();
  });

  it('skips /v1/teams for a guest while still syncing the directory', async () => {
    const base = seedWorkspaceDataSource.loadInitialSnapshot();
    const guest = base.users.find((u) => u.orgRole === 'guest')!;
    const dataSource: WorkspaceDataSource = {
      id: 'test-guest',
      mode: 'api',
      loadInitialSnapshot: () => ({ ...base, defaultUserId: guest.id }),
    };
    const { runtime, calls } = scriptedRuntime(
      {
        'GET /v1/contacts/directory?limit=200': () =>
          Response.json({
            data: [{ id: guest.id, displayName: 'Guest Updated', email: guest.email, role: 'guest', managerId: null, teamIds: [] }],
            nextCursor: null,
          }),
      },
      { migrated: ['contacts'] }
    );
    runtime.setCapabilities(['contacts']);

    let ctx!: ReturnType<typeof useAchilles>;
    function Probe() {
      ctx = useAchilles();
      return null;
    }

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['contacts']} migrated={['contacts']}>
            <AchillesProvider dataSource={dataSource}>
              <DirectorySyncBridge />
              <Probe />
            </AchillesProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );

    await waitFor(() => expect(ctx.currentUser.name).toBe('Guest Updated'));
    expect(calls.some((c) => c.key.startsWith('GET /v1/teams'))).toBe(false);
    expect(ctx.teams.length).toBe(base.teams.length);
  });

  it('sets acting user synchronously on demo mount, on switchCurrentUser and resets on resetDemoData', () => {
    const base = seedWorkspaceDataSource.loadInitialSnapshot();
    const secondUser = base.users[1];
    savePersistedWorkspace(base, {
      currentUserId: secondUser.id,
      darkMode: false,
      primaryTimezone: 'UTC',
      secondaryTimezone: 'none',
      calendarShowNonWorkingDays: false,
    });

    const events: string[] = [];
    const { runtime } = scriptedRuntime({});
    const wrapped = {
      router: runtime.router,
      setActingUser: (id: string) => events.push(`acting:${id}`),
      resetDemo: () => events.push('reset'),
    };
    const off = resetAllStores;
    void off;

    let ctx!: ReturnType<typeof useAchilles>;
    let epoch = 0;
    function Probe() {
      ctx = useAchilles();
      epoch = useSessionEpoch();
      return null;
    }

    render(
      <RuntimeProvider runtime={wrapped}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <Probe />
        </AchillesProvider>
      </RuntimeProvider>
    );

    // Synchronous first-render call for the restored persona, without bumping epoch during render.
    expect(events).toEqual([`acting:${secondUser.id}`]);
    expect(epoch).toBe(0);

    act(() => ctx.switchCurrentUser(base.users[0].id));
    expect(events).toEqual([`acting:${secondUser.id}`, `acting:${base.users[0].id}`]);
    expect(epoch).toBe(1);

    act(() => ctx.resetDemoData());
    expect(events).toEqual([`acting:${secondUser.id}`, `acting:${base.users[0].id}`, 'reset']);
    expect(epoch).toBe(2);
  });

  it('derives activeProjectScope as null when applyDirectory removes the user from the owning team', () => {
    const base = seedWorkspaceDataSource.loadInitialSnapshot();
    const member = base.users.find((u) => u.orgRole === 'member')!;
    const team = base.teams.find((t) => t.memberIds.includes(member.id) && t.leadId !== member.id)!;
    const teamProject = {
      ...base.projects[0],
      id: 'proj-team-only',
      key: 'TMO',
      name: 'Team Only Project',
      visibility: 'team' as const,
      status: 'active' as const,
      ownerTeamId: team.id,
      leadId: team.leadId,
      memberIds: [team.leadId],
    };
    const dataSource = {
      id: 'team-scope-test',
      mode: 'demo' as const,
      loadInitialSnapshot: () => ({
        ...base,
        defaultUserId: member.id,
        projects: [...base.projects, teamProject],
      }),
    };

    let ctx!: ReturnType<typeof useAchilles>;
    function Probe() {
      ctx = useAchilles();
      return null;
    }

    render(
      <AchillesProvider dataSource={dataSource}>
        <Probe />
      </AchillesProvider>
    );

    act(() => ctx.setActiveProjectScope(teamProject.id));
    expect(ctx.activeProjectScope).toBe(teamProject.id);

    // Directory update removes the member from the owning team -> activeProjectScope becomes null.
    act(() =>
      ctx.applyDirectory(
        [
          {
            id: member.id,
            displayName: member.name,
            email: member.email,
            role: member.orgRole,
            teamIds: [],
            departmentId: null,
            managerId: null,
            jobTitle: member.role,
            timeZone: null,
            workingHours: null,
          },
          {
            id: team.leadId,
            displayName: base.users.find((u) => u.id === team.leadId)!.name,
            email: base.users.find((u) => u.id === team.leadId)!.email,
            role: base.users.find((u) => u.id === team.leadId)!.orgRole,
            teamIds: [team.id],
            departmentId: null,
            managerId: null,
            jobTitle: '',
            timeZone: null,
            workingHours: null,
          },
        ],
        [
          {
            id: team.id,
            name: team.name,
            handle: team.handle,
            description: team.description,
            leadId: team.leadId,
            defaultSpaceId: team.defaultSpaceId ?? null,
            memberCount: 1,
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
        ]
      )
    );
    expect(ctx.activeProjectScope).toBeNull();
  });
});
