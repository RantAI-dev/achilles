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
import { expectAbsent } from '../../../test/expectAbsent';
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

async function search(text: string) {
  await userEvent.click(screen.getByRole('button', { name: 'Search people' }));
  await userEvent.type(screen.getByRole('searchbox', { name: 'Search people' }), text);
}

describe('ContactsModule feature gating and tab fallbacks', () => {
  it('hides departments, row actions, presence, New group chat and inline agents when unbacked', async () => {
    const childDept = departmentFixtures.find((d) => Boolean(d.parentId))!;
    mountGatedContacts({ capabilities: ['contacts'], departmentId: childDept.id });

    // The department filter is bypassed when contacts.departments is off, so everyone stays listed.
    expect(await screen.findByRole('button', { name: /Alex Morgan/, pressed: false })).toBeTruthy();
    expect(screen.getByText('Jordan Lee')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Everyone' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Org chart' }));

    expectAbsent(screen.queryByRole('button', { name: /New group chat/ }));
    expectAbsent(screen.queryByRole('button', { name: /^Message / }));
    expectAbsent(screen.queryByRole('button', { name: /^Email / }));
    expectAbsent(screen.queryByText('Available'));
    expectAbsent(screen.queryByTitle('Available'));

    await search('Policy');
    expectAbsent(screen.queryByRole('list', { name: 'Matching AI agents' }));
  });

  it('shows the row actions when the capabilities are on', async () => {
    const childDept = departmentFixtures.find((d) => Boolean(d.parentId))!;
    mountDirectory({ capabilities: ALL_FEATURES, departmentId: childDept.id });
    expect(await screen.findByRole('button', { name: /Alex Morgan/, pressed: false })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /^Message / }).length).toBeGreaterThan(0);
  }, 15000); // Mounts the directory; the 5 s default budget is too short under load.

  it('lists matching AI agents under a people search when agents are on', async () => {
    mountGatedContacts({ capabilities: ALL_FEATURES });
    await screen.findByRole('button', { name: /Alex Morgan/, pressed: false });
    await search('Policy');
    expect(screen.getByRole('list', { name: 'Matching AI agents' })).toBeTruthy();
  });

  it("offers the team's Space in its menu only with the workspace capability", async () => {
    const withSpace = seedWorkspaceDataSource.loadInitialSnapshot().teams.find((t) => t.defaultSpaceId)!;
    const spacesPath = 'GET /v1/workspace/spaces?limit=100';
    const routes = {
      [spacesPath]: () =>
        Response.json({ data: [{ id: withSpace.defaultSpaceId, name: 'Server Space', icon: 'users' }], nextCursor: null }),
    };
    useContactsStore.setState({ selectedTeamId: withSpace.id });
    const without = mountGatedContacts({ capabilities: ['contacts'], tab: 'teams', routes });
    await userEvent.click(await screen.findByRole('button', { name: /actions$/ }));
    expect(await screen.findByRole('menuitem', { name: /Manage team/ })).toBeTruthy();
    await tick(50);
    expect(without.calls.filter((c) => c.key === spacesPath)).toHaveLength(0);
    // Neither the server's name nor the one in the sample data.
    expect(screen.queryAllByRole('menuitem', { name: /^Open / })).toHaveLength(0);
    without.view.unmount();

    useContactsStore.setState({ selectedTeamId: withSpace.id });
    mountGatedContacts({ capabilities: ['contacts', 'workspace'], tab: 'teams', routes });
    await userEvent.click(await screen.findByRole('button', { name: /actions$/ }));
    expect(await screen.findByRole('menuitem', { name: 'Open Server Space' })).toBeTruthy();
  });

  it('falls back hidden tabs to everyone for missing capabilities and for guests', async () => {
    for (const tab of ['groups', 'agents'] as const) {
      const v = mountWithSessionGate({ role: 'member', capabilities: ['contacts'], tab });
      expect(await screen.findByRole('heading', { level: 1, name: 'Everyone' }, { timeout: 4000 })).toBeTruthy();
      v.view.unmount();
    }

    for (const hiddenForGuest of ['teams', 'external', 'groups'] as const) {
      const vg = mountGatedContacts({ capabilities: ALL_FEATURES, role: 'guest', tab: hiddenForGuest });
      expect(screen.getByRole('heading', { level: 1, name: 'Collaborators' })).toBeTruthy();
      vg.view.unmount();
    }
  });
});
