import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { SessionGate } from '../../../auth/SessionGate';
import { API_ONLY, envelope, ME, scriptedRuntime, tick, type Route } from '../../../auth/__tests__/fakeServer';
import { AdminSidebarSection } from '../../../components/layout/AdminSidebarSection';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider } from '../../../store/AchillesContext';
import { expectAbsent } from '../../../test/expectAbsent';
import { AdminModule } from '../AdminModule';

const AT = '2026-11-11T08:30:00.000Z';
const GRACE = {
  id: '0193b2c4-0000-7000-8000-0000000000a1',
  displayName: 'Grace Hopper',
  email: 'grace@example.test',
  role: 'member' as const,
  managerId: null,
  teamIds: [] as string[],
};
const GUEST = {
  id: '0193b2c4-0000-7000-8000-0000000000a9',
  displayName: 'Guest User',
  email: 'guest@example.test',
  role: 'guest' as const,
  managerId: null,
  teamIds: [] as string[],
};

function setup(opts: {
  capabilities?: string[];
  extra?: Record<string, Route>;
  includeSidebar?: boolean;
} = {}) {
  const teams: Array<{
    id: string;
    handle: string;
    name: string;
    description: string;
    leadId: string;
    autoSpace: boolean;
    defaultSpaceId: string | null;
    memberCount: number;
    createdAt: string;
    updatedAt: string;
  }> = [
    {
      id: '0193b2c4-0000-7000-8000-000000000101',
      handle: 'core',
      name: 'Core Platform',
      description: 'Core engineering',
      leadId: ME.user.id,
      autoSpace: false,
      defaultSpaceId: null,
      memberCount: 1,
      createdAt: AT,
      updatedAt: AT,
    },
  ];
  const capabilities = opts.capabilities ?? ['admin', 'contacts'];
  const me = { ...ME, organization: { ...ME.organization, role: 'owner' as const }, capabilities };
  const { runtime, calls } = scriptedRuntime(
    {
      'GET /v1/auth/me': () => Response.json(me),
      'GET /v1/contacts/directory?limit=200': () =>
        Response.json({
          data: [
            { id: ME.user.id, displayName: ME.user.displayName, email: ME.user.email, role: 'owner', managerId: null, teamIds: [teams[0].id] },
            GRACE,
            GUEST,
          ],
          nextCursor: null,
        }),
      'GET /v1/teams?limit=200': () => Response.json({ data: teams, nextCursor: null }),
      'GET /v1/admin/users?limit=200': () =>
        Response.json({
          data: [
            { id: ME.user.id, email: ME.user.email, displayName: ME.user.displayName, role: 'owner', status: 'active', managerId: null, createdAt: AT },
          ],
          nextCursor: null,
        }),
      ...opts.extra,
    },
    { migrated: ['admin', 'admin.users', 'admin.teams', 'admin.ai_gov', 'teams', 'contacts', 'workspace', 'tasks', 'calendar', 'presence'] }
  );

  const view = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/admin', search: '' }}>
        <TooltipProvider>
          {opts.includeSidebar && <AdminSidebarSection />}
          <AdminModule />
        </TooltipProvider>
      </SessionGate>
    </QueryClientProvider>
  );
  return { teams, calls, unmount: view.unmount };
}

function setupWithMigrated(features: string[], extra: Record<string, Route> = {}) {
  const { runtime, calls } = scriptedRuntime(
    {
      'GET /v1/contacts/directory?limit=200': () =>
        Response.json({
          data: [
            { id: ME.user.id, displayName: ME.user.displayName, email: ME.user.email, role: 'owner', managerId: null, teamIds: [] },
            GRACE,
            GUEST,
          ],
          nextCursor: null,
        }),
      'GET /v1/teams?limit=200': () => Response.json({ data: [], nextCursor: null }),
      'GET /v1/workspace/spaces?limit=100': () => Response.json({ data: [], nextCursor: null }),
      'GET /v1/workspace/settings': () =>
        Response.json({ spaceCreationPolicy: 'admins_and_leads', canCreateSpace: true }),
      ...extra,
    },
    { migrated: features }
  );
  runtime.setCapabilities(features);
  const view = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={features} migrated={features}>
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <TooltipProvider>
              <AdminModule />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
  return { calls, unmount: view.unmount };
}

afterEach(async () => {
  await tick(10);
});

describe('AdminModule Teams tab and CreateTeamDialog', () => {
  it('gates Spaces, Projects, Calendar and governance controls by capability', async () => {
    const view = setup({ capabilities: ['admin', 'contacts'] });
    expect(await screen.findByRole('heading', { name: 'Teams & Spaces' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New Space' }) === null).toBe(true);
    expect(screen.queryByRole('heading', { name: 'Workspace Spaces' }) === null).toBe(true);
    expect(screen.queryByText('Linked Space') === null).toBe(true);
    expect(screen.queryByRole('heading', { name: /Calendar, Working Hours/ }) === null).toBe(true);
    expect(screen.queryByLabelText('Space creation policy') === null).toBe(true);
    expect(screen.queryByText(/team-owned/) === null).toBe(true);
    view.unmount();

    setupWithMigrated(['admin', 'admin.teams', 'contacts', 'workspace', 'tasks', 'calendar.settings']);
    expect(await screen.findByRole('heading', { name: 'Teams & Spaces' })).toBeTruthy();
    // The header button waits for the settings read to say this caller may create.
    expect(await screen.findByRole('button', { name: 'New Space' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Workspace Spaces' })).toBeTruthy();
    expect(screen.getByText('Linked Space')).toBeTruthy();
    expect(screen.getByRole('heading', { name: /Calendar, Working Hours/ })).toBeTruthy();
    expect(screen.getByLabelText('Space creation policy')).toBeTruthy();
    expect(screen.getByText(/team-owned/)).toBeTruthy();
  });

  it('creates a team via POST /v1/teams, hides autoSpace without workspace, and excludes guests from lead picker', async () => {
    const { teams, calls } = setup({
      capabilities: ['admin', 'contacts'],
      extra: {
        'POST /v1/teams': (body) => {
          const b = body as { name: string; handle: string; description: string; leadId: string; autoSpace: boolean };
          const created = {
            id: '0193b2c4-0000-7000-8000-000000000102',
            handle: b.handle,
            name: b.name,
            description: b.description,
            leadId: b.leadId,
            autoSpace: b.autoSpace,
            defaultSpaceId: null,
            memberCount: 1,
            createdAt: AT,
            updatedAt: AT,
          };
          teams.push(created);
          return Response.json(created, { status: 201 });
        },
      },
    });

    await screen.findByRole('heading', { name: 'Teams & Spaces' });
    await userEvent.click(screen.getByRole('button', { name: 'New Team' }));
    const dialog = await screen.findByRole('dialog', { name: 'New Team' });

    expectAbsent(within(dialog).queryByLabelText('Auto-create linked Space in Workspace'));

    await userEvent.click(within(dialog).getByRole('combobox', { name: 'Team Lead' }));
    expect(await screen.findByRole('option', { name: /Grace Hopper/ })).toBeTruthy();
    expectAbsent(screen.queryByRole('option', { name: /Guest User/ }));
    await userEvent.click(screen.getByRole('option', { name: /Grace Hopper/ }));

    await userEvent.type(within(dialog).getByLabelText('Team Name'), 'Security Ops');
    await userEvent.type(within(dialog).getByLabelText('Description'), 'Incident response');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create Team' }));

    const postCall = calls.find((c) => c.key === 'POST /v1/teams');
    expect(postCall?.body).toEqual({
      name: 'Security Ops',
      handle: 'security-ops',
      description: 'Incident response',
      leadId: GRACE.id,
      memberIds: [GRACE.id, ME.user.id],
      autoSpace: false,
    });
    expect(await screen.findByText('Security Ops')).toBeTruthy();
  });

  it('sends autoSpace true when workspace is enabled and shows server errors in role="alert"', async () => {
    const { calls } = setupWithMigrated(['admin', 'admin.teams', 'contacts', 'workspace'], {
      'POST /v1/teams': () =>
        envelope(409, 'conflict', { message: 'This handle is already taken in this organization.' }),
    });

    await screen.findByRole('heading', { name: 'Teams & Spaces' });
    await userEvent.click(screen.getByRole('button', { name: 'New Team' }));
    const dialog = await screen.findByRole('dialog', { name: 'New Team' });
    expect(within(dialog).getByLabelText('Auto-create linked Space in Workspace')).toBeTruthy();

    await userEvent.type(within(dialog).getByLabelText('Team Name'), 'Core Platform');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create Team' }));

    const postCall = calls.find((c) => c.key === 'POST /v1/teams');
    expect((postCall?.body as { autoSpace: boolean }).autoSpace).toBe(true);
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      'This handle is already taken in this organization.'
    );
  });

  it('shows the auto-created Space in the Spaces list after creating a team, without a reload', async () => {
    const spaces: Array<Record<string, unknown>> = [];
    const { calls } = setupWithMigrated(['admin', 'admin.teams', 'contacts', 'workspace'], {
      'GET /v1/workspace/spaces?limit=100': () => Response.json({ data: spaces, nextCursor: null }),
      'POST /v1/teams': (body) => {
        const b = body as { name: string; handle: string; leadId: string };
        const space = {
          id: '0193b2c4-0000-7000-8000-000000000104',
          name: b.name,
          description: '',
          visibility: 'team',
          defaultAccess: 'edit',
          teamId: '0193b2c4-0000-7000-8000-000000000104',
          icon: 'users',
          access: { role: 'manager' },
          createdAt: AT,
          updatedAt: AT,
        };
        spaces.push(space);
        return Response.json(
          { id: space.id, handle: b.handle, name: b.name, description: '', leadId: b.leadId, autoSpace: true, defaultSpaceId: space.id, memberCount: 1, createdAt: AT, updatedAt: AT },
          { status: 201 }
        );
      },
    });

    await screen.findByRole('heading', { name: 'Teams & Spaces' });
    await userEvent.click(screen.getByRole('button', { name: 'New Team' }));
    const dialog = await screen.findByRole('dialog', { name: 'New Team' });
    expect(within(dialog).getByLabelText('Auto-create linked Space in Workspace')).toBeTruthy();
    await userEvent.type(within(dialog).getByLabelText('Team Name'), 'Naval Ops');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create Team' }));
    expect((calls.find((c) => c.key === 'POST /v1/teams')?.body as { autoSpace: boolean }).autoSpace).toBe(true);
    // Only a row of the Spaces list has this button.
    expect(await screen.findByRole('button', { name: 'Open Naval Ops' })).toBeTruthy();
  });

  it('navigates from AdminSidebarSection Users button to UsersTab', async () => {
    setup({ capabilities: ['admin', 'contacts'], includeSidebar: true });
    const usersBtn = await screen.findByRole('button', { name: 'Users' });
    await userEvent.click(usersBtn);
    expect(await screen.findByRole('heading', { name: 'Users' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Invite user' })).toBeTruthy();
  });
});
