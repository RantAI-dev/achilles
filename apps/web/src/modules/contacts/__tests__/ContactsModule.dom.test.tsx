import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { API_ONLY, envelope, scriptedRuntime } from '../../../auth/__tests__/fakeServer';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { expectAbsent } from '../../../test/expectAbsent';
import { ContactsModule } from '../ContactsModule';
import { useContactsStore } from '../contactsStore';
import { ENGINEERING_DEPARTMENT_ID, PRODUCT_DEPARTMENT_ID, chartNode, listedPeople, mountDirectory } from './directoryHarness';

const CAPS = ['contacts', 'contacts.departments'];

describe('ContactsModule people list', () => {
  it('lists everyone when no department is chosen', async () => {
    mountDirectory({ capabilities: CAPS });
    expect(await screen.findByRole('heading', { level: 1, name: 'Everyone' })).toBeTruthy();
    await screen.findByText('Jordan Lee');
    expect(listedPeople().some((n) => n.includes('Alex Morgan'))).toBe(true);
    expect(listedPeople().some((n) => n.includes('Jordan Lee'))).toBe(true);
  }, 15000); // Mounts the directory; the 5 s default budget is too short under load.

  it('lists a department with everyone below it', async () => {
    mountDirectory({ capabilities: CAPS, departmentId: ENGINEERING_DEPARTMENT_ID });
    expect(await screen.findByRole('heading', { level: 1, name: 'Engineering' })).toBeTruthy();
    await screen.findByText('Jordan Lee');
    // David Kim is in Frontend, under Engineering; Alex Morgan is in Product.
    expect(screen.getByText('David Kim')).toBeTruthy();
    expectAbsent(screen.queryByText('Alex Morgan'));
  }, 15000);

  it('picks a department from the sidebar', async () => {
    mountDirectory({ capabilities: CAPS, departmentId: PRODUCT_DEPARTMENT_ID, sidebar: true });
    await screen.findByText('Alex Morgan');
    const menu = screen.getByRole('navigation', { name: 'Contacts' });
    await userEvent.click(Array.from(menu.querySelectorAll('button')).find((b) => b.textContent?.startsWith('Engineering'))!);
    expect(await screen.findByText('Jordan Lee')).toBeTruthy();
    expectAbsent(screen.queryByText('Alex Morgan'));
  }, 15000);

  it('opens the org chart and lists the department chosen on it', async () => {
    mountDirectory({ capabilities: CAPS });
    await screen.findByText('Jordan Lee');
    await userEvent.click(screen.getByRole('button', { name: 'Org chart' }));
    expect(screen.getByRole('heading', { level: 1, name: 'Org chart' })).toBeTruthy();
    await userEvent.click(chartNode('Engineering'));
    expect(await screen.findByRole('heading', { level: 1, name: 'Engineering' })).toBeTruthy();
    expectAbsent(screen.queryByText('Alex Morgan'));
  }, 15000);

  it('lists departments, teams and groups in the sidebar when their capabilities are on', async () => {
    mountDirectory({ capabilities: [...CAPS, 'contacts.groups'], sidebar: true });
    const menu = await screen.findByRole('navigation', { name: 'Contacts' });
    expect(await screen.findByText('Departments')).toBeTruthy();
    expect(await screen.findByText('Groups')).toBeTruthy();
    // The organization root is Everyone, so its departments start at the top level.
    expect(Array.from(menu.querySelectorAll('button')).some((b) => b.textContent?.startsWith('RantAI'))).toBe(false);
  }, 15000);

  it('offers no org chart without the departments capability', async () => {
    mountDirectory({ capabilities: ['contacts'] });
    await screen.findByText('Jordan Lee');
    expectAbsent(screen.queryByRole('button', { name: 'Org chart' }));
  }, 15000);
});

const AT = '2026-11-11T08:30:00.000Z';
const SNAP = seedWorkspaceDataSource.loadInitialSnapshot();
const TEAM = SNAP.teams.find((t) => t.defaultSpaceId)!;
const SPACE_ID = TEAM.defaultSpaceId!;

function spaceResponse(id: string, name: string) {
  return {
    id,
    name,
    description: '',
    visibility: 'team',
    defaultAccess: 'edit',
    teamId: TEAM.id,
    icon: 'users',
    access: { role: 'manager' },
    createdAt: AT,
    updatedAt: AT,
  };
}

function TeamsProbe() {
  const { setContactsTab, activeModule, selectedSpaceId, driveSection } = useAchilles();
  useEffect(() => {
    useContactsStore.setState({ selectedTeamId: TEAM.id });
    setContactsTab('teams');
  }, [setContactsTab]);
  return (
    <div hidden>
      <span data-testid="nav-module">{activeModule}</span>
      <span data-testid="nav-space">{selectedSpaceId ?? 'none'}</span>
      <span data-testid="nav-section">{driveSection}</span>
    </div>
  );
}

function mountTeams(spaces: () => Response | Promise<Response>) {
  const features = ['contacts', 'workspace'];
  const { runtime } = scriptedRuntime(
    {
      'GET /v1/contacts/directory?limit=200': () =>
        Response.json({
          data: [
            { id: SNAP.defaultUserId, displayName: SNAP.users[0].name, email: SNAP.users[0].email, role: 'owner', managerId: null, teamIds: [TEAM.id] },
          ],
          nextCursor: null,
        }),
      'GET /v1/contacts/external?limit=200': () => Response.json({ data: [], nextCursor: null }),
      'GET /v1/departments?limit=200': () => Response.json({ data: [], nextCursor: null }),
      'GET /v1/workspace/spaces?limit=100': spaces,
    },
    { migrated: features }
  );
  runtime.setCapabilities(features);
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={features} migrated={features}>
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <TooltipProvider>
              <TeamsProbe />
              <ContactsModule />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

describe('ContactsModule team Space menu item', () => {
  afterEach(() => cleanup());

  const openTeamMenu = async () =>
    userEvent.click(await screen.findByRole('button', { name: `${TEAM.name} actions` }));

  it('offers the Space only when the Spaces list holds the team Space, and stays quiet when the list fails', async () => {
    for (const answer of [() => Response.json({ data: [], nextCursor: null }), () => envelope(500, 'internal')]) {
      let answered = false;
      const mounted = mountTeams(() => {
        answered = true;
        return answer();
      });
      await waitFor(() => expect(answered).toBe(true));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await openTeamMenu();
      expect(await screen.findByRole('menuitem', { name: /Manage team/ })).toBeTruthy();
      // Neither the server's name nor any name from the sample data.
      expect(screen.queryAllByRole('menuitem', { name: /^Open / })).toHaveLength(0);
      expect(screen.queryAllByRole('alert')).toHaveLength(0);
      mounted.unmount();
    }

    mountTeams(() =>
      Response.json({ data: [spaceResponse(SPACE_ID, 'Server Visible Space')], nextCursor: null })
    );
    await openTeamMenu();
    expect(await screen.findByRole('menuitem', { name: 'Open Server Visible Space' })).toBeTruthy();
  });

  it('opens the team Space in Workspace from the menu', async () => {
    mountTeams(() =>
      Response.json({ data: [spaceResponse(SPACE_ID, 'Server Visible Space')], nextCursor: null })
    );
    await openTeamMenu();
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Open Server Visible Space' }));
    expect(screen.getByTestId('nav-module').textContent).toBe('workspace');
    expect(screen.getByTestId('nav-space').textContent).toBe(SPACE_ID);
    expect(screen.getByTestId('nav-section').textContent).toBe('wiki');
  });

  it("names the team's lead in its list and says what the team is for", async () => {
    mountTeams(() => Response.json({ data: [], nextCursor: null }));
    expect(await screen.findByText(TEAM.description)).toBeTruthy();
    const leads = screen.getAllByRole('button', { name: /Team lead/ });
    expect(leads).toHaveLength(1);
    expect(leads[0].textContent).toContain(SNAP.users.find((u) => u.id === TEAM.leadId)!.name);
  });
});
