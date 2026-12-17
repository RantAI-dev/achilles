import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { SessionGate } from '../../../auth/SessionGate';
import { ME, envelope, scriptedRuntime, tick, type Route } from '../../../auth/__tests__/fakeServer';
import type { WorkspaceDataSource } from '../../../data/dataSource';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import type { ContactsTab } from '../../../store/types';
import { ContactsModule } from '../ContactsModule';
import { useContactsStore } from '../contactsStore';
import departmentFixtures from '../../../demo/fixtures/departments.json';
import { directoryRoutes, mountDirectory } from './directoryHarness';
import { ExternalContactsTab } from '../ExternalContactsTab';
import { AddExternalContact } from '../AddExternalContact';

const AT = '2026-11-11T08:30:00.000Z';
const ALL_FEATURES = [
  'contacts',
  'contacts.departments',
  'chat',
  'mail',
  'meetings',
  'presence',
  'calendar',
  'workspace',
  'agents',
];

const INCOMING_ROW = {
  id: 'c-err-in',
  direction: 'incoming',
  status: 'pending',
  email: 'ina@northwind.test',
  contact: {
    userId: '0193b2c4-0000-7000-8000-00000000c001',
    displayName: 'Ina Incoming',
    email: 'ina@northwind.test',
    organizationName: 'Northwind',
  },
  createdAt: AT,
  updatedAt: AT,
};

function makeSeededDataSource(opts: { role?: 'owner' | 'member' | 'guest' } = {}): WorkspaceDataSource {
  return {
    id: `contacts-gating-${opts.role ?? 'owner'}`,
    mode: 'api',
    loadInitialSnapshot: () => {
      const snap = seedWorkspaceDataSource.loadInitialSnapshot();
      const targetUser = opts.role
        ? snap.users.find((u) => u.orgRole === opts.role) ?? snap.users[0]
        : snap.users[0];
      return {
        ...snap,
        defaultUserId: targetUser.id,
      };
    },
  };
}

function TabAndDeptSetter({
  tab,
  departmentId,
}: {
  tab?: ContactsTab;
  departmentId?: string;
}) {
  const { setContactsTab } = useAchilles();
  useEffect(() => {
    if (tab) setContactsTab(tab);
    if (departmentId) useContactsStore.setState({ selectedDepartmentId: departmentId });
  }, [tab, departmentId, setContactsTab]);
  return null;
}

function mountWithSessionGate(opts: {
  role?: 'owner' | 'member' | 'guest';
  capabilities?: string[];
  routes?: Record<string, Route>;
  tab?: ContactsTab;
  children?: React.ReactNode;
}) {
  const me = {
    ...ME,
    organization: { ...ME.organization, role: opts.role ?? 'member' },
    capabilities: opts.capabilities ?? ['contacts'],
  };
  const { runtime, calls } = scriptedRuntime(
    {
      'GET /v1/auth/me': () => Response.json(me),
      'GET /v1/contacts/external?limit=200': () => Response.json({ data: [], nextCursor: null }),
      'GET /v1/contacts/directory?limit=200': () =>
        Response.json({
          data: [
            {
              id: me.user.id,
              displayName: me.user.displayName,
              email: me.user.email,
              role: me.organization.role,
              teamIds: [],
            },
          ],
          nextCursor: null,
        }),
      'GET /v1/teams?limit=200': () => Response.json({ data: [], nextCursor: null }),
      ...opts.routes,
    },
    { migrated: ['admin', 'admin.users', 'admin.teams', 'teams', 'contacts'] }
  );
  const view = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/contacts', search: '' }}>
        <TabAndDeptSetter tab={opts.tab} />
        {opts.children ?? <ContactsModule />}
      </SessionGate>
    </QueryClientProvider>
  );
  return { view, calls };
}

function mountGatedContacts(opts: {
  capabilities: string[];
  role?: 'owner' | 'member' | 'guest';
  tab?: ContactsTab;
  departmentId?: string;
  routes?: Record<string, Route>;
}) {
  const { runtime, calls } = scriptedRuntime(
    {
      ...directoryRoutes(),
      'GET /v1/contacts/external?limit=200': () => Response.json({ data: [], nextCursor: null }),
      ...opts.routes,
    },
    { migrated: ALL_FEATURES }
  );
  runtime.setCapabilities(opts.capabilities);
  const view = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider
          config={{ mode: 'api', hybrid: false }}
          capabilities={opts.capabilities}
          migrated={ALL_FEATURES}
        >
          <AchillesProvider dataSource={makeSeededDataSource({ role: opts.role })}>
            <TabAndDeptSetter tab={opts.tab} departmentId={opts.departmentId} />
            <ContactsModule />
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
  return { view, calls };
}

afterEach(async () => {
  await tick(10);
});

describe('ExternalContactsTab mutation error alerts', () => {
  it('shows role="alert" with field errors next to the request input and inside a failing row', async () => {
    mountWithSessionGate({
      routes: {
        'GET /v1/contacts/external?limit=200': () =>
          Response.json({ data: [INCOMING_ROW], nextCursor: null }),
        'POST /v1/contacts/external': () =>
          envelope(400, 'invalid_request', {
            message: 'The request is not valid.',
            errors: [{ field: '/email', code: 'invalid', message: 'Use a valid email address.' }],
          }),
        'POST /v1/contacts/external/c-err-in/accept': () =>
          envelope(409, 'conflict', {
            message: 'Only a pending incoming contact request can be accepted.',
          }),
      },
      children: (
        <>
          <AddExternalContact />
          <ExternalContactsTab />
        </>
      ),
    });

    const row = await screen.findByRole('listitem', { name: /ina@northwind\.test/ }, { timeout: 4000 });
    await userEvent.click(screen.getByRole('button', { name: 'Add contact' }));
    await userEvent.type(screen.getByLabelText('Email address'), 'bad-email');
    await userEvent.click(screen.getByRole('button', { name: 'Send request' }));

    const alertsAfterRequest = await screen.findAllByRole('alert');
    expect(alertsAfterRequest.some((el) => el.textContent?.includes('Use a valid email address.'))).toBe(true);

    await userEvent.click(within(row).getByRole('button', { name: 'Accept' }));
    const rowAlert = await within(row).findByRole('alert');
    expect(rowAlert.textContent).toContain('Only a pending incoming contact request can be accepted.');
  });
});

describe('ContactsModule feature gating and tab fallbacks', () => {
  it('hides departments, card actions, presence, working hours, New Group Chat and inline agents when unbacked', async () => {
    const childDept = departmentFixtures.find((d) => Boolean(d.parentId))!;

    mountGatedContacts({
      capabilities: ['contacts'],
      departmentId: childDept.id,
    });

    // Department filter is bypassed when contacts.departments is off, so members across departments stay visible.
    expect(screen.getByRole('heading', { level: 3, name: 'Alex Morgan' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 3, name: 'Jordan Lee' })).toBeTruthy();

    // Department header and department chips are hidden.
    expect(screen.queryByText(/Department Head:/)).toBeNull();
    expect(screen.queryByText('Synced Team Directory')).toBeNull();

    // Header New Group Chat and card actions / presence / working hours are hidden.
    expect(screen.queryByRole('button', { name: 'New Group Chat' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Message' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Email' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Meet' })).toBeNull();
    expect(screen.queryByText('Available')).toBeNull();
    expect(screen.queryByTitle('Available')).toBeNull();
    expect(screen.queryByText(/09:00/)).toBeNull();

    // Inline AI Agents search stays hidden without agents capability.
    await userEvent.type(screen.getByPlaceholderText('Search contacts...'), 'Policy');
    expect(screen.queryByRole('list', { name: 'Matching AI agents' })).toBeNull();
  });

  it('shows gated controls when capabilities are enabled', async () => {
    const childDept = departmentFixtures.find((d) => Boolean(d.parentId))!;

    mountDirectory({
      capabilities: ALL_FEATURES,
      departmentId: childDept.id,
    });

    expect(await screen.findByText(/Head:/)).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Message' }).length).toBeGreaterThan(0);
  });

  it('shows the inline AI Agents search when agents are enabled', async () => {
    const childDept = departmentFixtures.find((d) => Boolean(d.parentId))!;
    mountGatedContacts({
      capabilities: ALL_FEATURES,
      departmentId: childDept.id,
    });

    await userEvent.type(screen.getByPlaceholderText('Search contacts & AI agents...'), 'Policy');
    expect(screen.getByRole('list', { name: 'Matching AI agents' })).toBeTruthy();
  });

  it('hides linked-space button on Teams tab when workspace capability is absent', async () => {
    const defaultSpaceId = seedWorkspaceDataSource.loadInitialSnapshot().teams.find((t) => t.defaultSpaceId)!
      .defaultSpaceId!;
    const spacesPath = 'GET /v1/workspace/spaces?limit=100';
    const routes = {
      [spacesPath]: () =>
        Response.json({ data: [{ id: defaultSpaceId, name: 'Server Space', icon: 'users' }], nextCursor: null }),
    };
    const without = mountGatedContacts({ capabilities: ['contacts'], tab: 'teams', routes });
    expect(screen.getByRole('heading', { level: 1, name: 'Teams' })).toBeTruthy();
    await tick(50);
    expect(without.calls.filter((c) => c.key === spacesPath)).toHaveLength(0);
    // Neither the server's name nor the one in the sample data.
    expect(screen.queryAllByRole('button', { name: /Server Space|Product & Engineering/ })).toHaveLength(0);
    without.view.unmount();

    mountGatedContacts({ capabilities: ['contacts', 'workspace'], tab: 'teams', routes });
    expect((await screen.findAllByRole('button', { name: 'Server Space' })).length).toBeGreaterThan(0);
  });

  it('falls back hidden tabs to org for missing capabilities and for guests', async () => {
    const v1 = mountWithSessionGate({
      role: 'member',
      capabilities: ['contacts'],
      tab: 'groups',
    });
    expect(await screen.findByRole('heading', { level: 1, name: 'Org Chart' }, { timeout: 4000 })).toBeTruthy();
    v1.view.unmount();

    const v2 = mountWithSessionGate({
      role: 'member',
      capabilities: ['contacts'],
      tab: 'agents',
    });
    expect(await screen.findByRole('heading', { level: 1, name: 'Org Chart' }, { timeout: 4000 })).toBeTruthy();
    v2.view.unmount();

    for (const hiddenForGuest of ['teams', 'external', 'groups'] as const) {
      const vg = mountGatedContacts({
        capabilities: ALL_FEATURES,
        role: 'guest',
        tab: hiddenForGuest,
      });
      expect(screen.getByRole('heading', { level: 1, name: 'Shared Collaborators' })).toBeTruthy();
      vg.view.unmount();
    }
  });
});
