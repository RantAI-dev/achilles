import { expectAbsent } from '../../../test/expectAbsent';
import { describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { scriptedRuntime } from '../../../auth/__tests__/fakeServer';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { ContactsModule } from '../ContactsModule';
import { ContactProfilePanel } from '../ContactProfilePanel';
import { useContactsStore } from '../contactsStore';
import { useWorkTeams } from '../../tasks/workTeams/useWorkTeams';
import { FocusSwitcher } from '../../tasks/workTeams/ui/FocusSwitcher';
import { PeopleTeamsDirectory } from '../../tasks/workTeams/ui/PeopleTeamsDirectory';
import { WorkTeamsPage } from '../../tasks/workTeams/ui/WorkTeamsPage';

const CAPS = ['contacts', 'contacts.departments', 'chat', 'tasks'];
const Q4L = 'project:cd2950df-214e-5dc4-9888-99cb2f27d926';
const JORDAN = {
  id: 'bbe2cf7c-b6d5-565d-80bc-6c8ba52fdf2e',
  name: 'Jordan Lee',
  title: 'Engineering Lead',
  email: 'jordan@rantai.test',
  departmentName: 'Engineering',
};

function mountWithProviders(children: React.ReactNode, capabilities = CAPS) {
  const snap = seedWorkspaceDataSource.loadInitialSnapshot();
  const directory = snap.users.map((u) => ({
    id: u.id,
    displayName: u.name,
    email: u.email,
    jobTitle: u.role,
    role: u.orgRole,
    managerId: u.managerId ?? null,
    departmentId: u.departmentId || null,
    teamIds: snap.teams.filter((t) => t.leadId === u.id || t.memberIds.includes(u.id)).map((t) => t.id),
  }));
  const scripted = scriptedRuntime(
    {
      'GET /v1/contacts/directory?limit=200': () => Response.json({ data: directory, nextCursor: null }),
      'GET /v1/departments?limit=200': () => Response.json({ data: [], nextCursor: null }),
      'GET /v1/contacts/external?limit=200': () => Response.json({ data: [], nextCursor: null }),
      'GET /v1/teams?limit=200': () => Response.json({ data: [], nextCursor: null }),
      'GET /v1/user-groups?limit=200': () => Response.json({ data: [], nextCursor: null }),
    },
    { migrated: ['contacts', 'contacts.departments', 'contacts.groups', 'chat', 'teams'] }
  );
  scripted.runtime.setCapabilities(capabilities);
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={scripted.runtime}>
        <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={capabilities}>
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <TooltipProvider>{children}</TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

function StateProbe() {
  const wt = useWorkTeams();
  const { activeModule } = useAchilles();
  return (
    <output
      data-testid="people-state"
      data-page={wt.page ? `${wt.page.kind}:${wt.page.kind === 'team' ? `${wt.page.teamId}:${wt.page.tab}` : wt.page.context}` : ''}
      data-focus={wt.focus ?? ''}
      data-module={activeModule}
    />
  );
}

function OpenTeamsDirectory() {
  const { setContactsTab } = useAchilles();
  useEffect(() => {
    useContactsStore.setState({ teamsDirectory: true, selectedTeamId: null, profileId: null, chartOpen: false });
    setContactsTab('teams');
  }, [setContactsTab]);
  return null;
}

describe('People Teams and profile roles', () => {
  it('lists all teams with counts, searches name and handle, pins, and opens the same team work and contexts', async () => {
    const user = userEvent.setup();
    mountWithProviders(
      <>
        <OpenTeamsDirectory />
        <ContactsModule />
        <StateProbe />
      </>
    );
    expect(await screen.findByRole('heading', { level: 1, name: 'Teams' })).toBeTruthy();
    const list = await screen.findByRole('list', { name: 'Teams' });
    const row = within(list).getByText('Engineering').closest('li')!;
    expect(within(row).getByText('3 members')).toBeTruthy();
    expect(within(row).getByText('2 contexts')).toBeTruthy();
    const labels = list.previousElementSibling!;
    expect(Array.from(labels.children, (label) => label.textContent)).toEqual(['Team', 'Members', 'Contexts']);
    expect(labels.getAttribute('aria-hidden')).toBe('true');

    await user.click(within(row).getByRole('button', { name: 'Pin Engineering' }));
    expect(within(row).getByRole('button', { name: 'Unpin Engineering' }).getAttribute('aria-pressed')).toBe('true');

    await user.click(screen.getByRole('button', { name: 'Search teams' }));
    await user.type(screen.getByRole('searchbox', { name: 'Search teams' }), 'engineering');
    expect(await within(screen.getByRole('list', { name: 'Teams' })).findByText('Engineering')).toBeTruthy();
    expectAbsent(within(screen.getByRole('list', { name: 'Teams' })).queryByText('Leadership'));

    await user.click(screen.getByRole('button', { name: 'Open contexts for Engineering' }));
    await waitFor(() =>
      expect(screen.getByTestId('people-state').dataset.page).toBe(
        'team:abba459e-8f2d-5ac3-900c-5b961a21b6ff:contexts'
      )
    );
    expect(screen.getByTestId('people-state').dataset.module).toBe('tasks');

    await user.click(screen.getByRole('button', { name: /^Engineering @engineering/ }));
    await waitFor(() =>
      expect(screen.getByTestId('people-state').dataset.page).toBe(
        'team:abba459e-8f2d-5ac3-900c-5b961a21b6ff:work'
      )
    );
  }, 25000);

  it('shows visible team and direct roles on a profile, and links each back to the roster or team', async () => {
    const user = userEvent.setup();
    function Surface() {
      const wt = useWorkTeams();
      return (
        <>
          <FocusSwitcher teams={wt} />
          <WorkTeamsPage onCreateWork={() => {}} />
          <StateProbe />
        </>
      );
    }
    mountWithProviders(
      <>
        <Surface />
        <ContactProfilePanel person={JORDAN} onClose={() => {}} />
      </>
    );
    const profile = await screen.findByRole('complementary', { name: 'Jordan Lee profile' });
    const roles = await within(profile).findByRole('region', { name: 'Roles across Achilles' });
    expect(within(roles).getAllByText('Engineering').length).toBeGreaterThan(0);
    expect(within(roles).getByText('Engineering PIC')).toBeTruthy();
    expect(within(roles).getByText('Reviewer')).toBeTruthy();

    await user.click(within(roles).getByRole('button', { name: 'Open Q4 Launch roster' }));
    await waitFor(() => expect(screen.getByTestId('people-state').dataset.page).toBe(`roster:${Q4L}`));
    expect(screen.getByTestId('people-state').dataset.focus).toBe(Q4L);

    // Add a direct role through the roster, then it appears on the same profile as Individual.
    await user.click(screen.getAllByRole('button', { name: 'Add person' })[0]);
    const addPerson = await screen.findByRole('dialog', { name: 'Add person' });
    await user.click(within(addPerson).getByRole('combobox', { name: 'Person' }));
    await user.click(await screen.findByRole('option', { name: 'Jordan Lee' }));
    await user.type(within(addPerson).getByLabelText(/Role in Q4 Launch/), 'Security reviewer');
    await user.click(within(addPerson).getByRole('button', { name: 'Add person' }));
    await waitFor(() => expectAbsent(screen.queryByRole('dialog', { name: 'Add person' })));
    expect(within(roles).getByText('Individual')).toBeTruthy();
    expect(within(roles).getByText('Security reviewer')).toBeTruthy();

    const teamLink = within(roles)
      .getAllByRole('button')
      .find((b) => b.textContent?.trim() === 'Engineering');
    expect(teamLink).toBeTruthy();
    await user.click(teamLink!);
    await waitFor(() =>
      expect(screen.getByTestId('people-state').dataset.page).toBe(
        'team:abba459e-8f2d-5ac3-900c-5b961a21b6ff:members'
      )
    );
  }, 30000);

  it('gives the focus back to New team when its dialog is dismissed', async () => {
    const user = userEvent.setup();
    mountWithProviders(<PeopleTeamsDirectory search="" />, [...CAPS, 'admin', 'admin.teams']);
    const newTeam = await screen.findByRole('button', { name: 'New team' });
    for (const dismiss of [
      () => user.keyboard('{Escape}'),
      () => user.click(screen.getByRole('button', { name: 'Cancel' })),
    ]) {
      await user.click(newTeam);
      const dialog = await screen.findByRole('dialog', { name: 'New team' });
      await waitFor(() => expect(document.activeElement === within(dialog).getAllByRole('textbox')[0]).toBe(true));
      await dismiss();
      await waitFor(() => expectAbsent(screen.queryByRole('dialog', { name: 'New team' })));
      await waitFor(() => expect(document.activeElement === newTeam).toBe(true));
    }
  }, 25000);
});
