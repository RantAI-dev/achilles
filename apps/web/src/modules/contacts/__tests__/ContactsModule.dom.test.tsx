import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { API_ONLY, envelope, scriptedRuntime } from '../../../auth/__tests__/fakeServer';
import workspaceFixture from '../../../demo/fixtures/workspace.json';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { ContactsModule } from '../ContactsModule';
import { ENGINEERING_DEPARTMENT_ID, PRODUCT_DEPARTMENT_ID, mountDirectory } from './directoryHarness';

describe('ContactsModule org chart', () => {
  it('lists only the direct members of the selected department', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments'], departmentId: PRODUCT_DEPARTMENT_ID });

    expect(await screen.findByRole('button', { name: /Alex Morgan/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Jordan Lee/ })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: /Engineering.*(people|person)/ }));

    expect(await screen.findByRole('button', { name: /Jordan Lee/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Alex Morgan/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Engineering.*(people|person)/, pressed: true })).toBeTruthy();
  });

  it('marks the selected department from the contacts store, not the shell', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments'], departmentId: ENGINEERING_DEPARTMENT_ID });
    expect(await screen.findByRole('button', { name: /Jordan Lee/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Engineering.*(people|person)/, pressed: true })).toBeTruthy();
  });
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

describe('ContactsModule team Space button', () => {
  afterEach(() => cleanup());

  it('shows the button only when the Spaces list holds the team Space, and stays quiet when the list fails', async () => {
    // With no Space in the list, the cards offer their people only: no button names any Space.
    const prototypeNames = workspaceFixture.spaces.map((space) => space.name);
    const spaceButtons = () =>
      screen.queryAllByRole('button').filter((b) => prototypeNames.includes(b.textContent?.trim() ?? ''));
    for (const answer of [() => Response.json({ data: [], nextCursor: null }), () => envelope(500, 'internal')]) {
      let answered = false;
      const mounted = mountTeams(() => {
        answered = true;
        return answer();
      });
      expect(await screen.findByRole('heading', { name: TEAM.name })).toBeTruthy();
      await waitFor(() => expect(answered).toBe(true));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(spaceButtons()).toEqual([]);
      expect(screen.queryAllByRole('alert')).toHaveLength(0);
      mounted.unmount();
    }

    mountTeams(() =>
      Response.json({ data: [spaceResponse(SPACE_ID, 'Server Visible Space')], nextCursor: null })
    );
    expect(await screen.findByRole('button', { name: /Server Visible Space/ })).toBeTruthy();
  });

  it('opens the team Space in Workspace from the button', async () => {
    mountTeams(() =>
      Response.json({ data: [spaceResponse(SPACE_ID, 'Server Visible Space')], nextCursor: null })
    );
    await userEvent.click(await screen.findByRole('button', { name: /Server Visible Space/ }));
    expect(screen.getByTestId('nav-module').textContent).toBe('workspace');
    expect(screen.getByTestId('nav-space').textContent).toBe(SPACE_ID);
    expect(screen.getByTestId('nav-section').textContent).toBe('wiki');
  });
});
