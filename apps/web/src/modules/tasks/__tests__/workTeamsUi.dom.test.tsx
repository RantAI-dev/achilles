import { expectAbsent } from '../../../test/expectAbsent';
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../api/AccessProvider';
import { demoRuntime } from '../../../api/demoRuntime';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { useContactsStore } from '../../contacts/contactsStore';
import { TasksSidebarSection } from '../TasksSidebarSection';
import { useWorkTeams } from '../workTeams/useWorkTeams';
import { FocusSwitcher } from '../workTeams/ui/FocusSwitcher';
import { WorkTeamsPage } from '../workTeams/ui/WorkTeamsPage';
import type { ContextKey } from '../workTeams/contract';

const Q4L = 'project:cd2950df-214e-5dc4-9888-99cb2f27d926';
const ELENA = 'd4cc8050-8209-5c02-b950-b6469d957f36';
const JORDAN = 'bbe2cf7c-b6d5-565d-80bc-6c8ba52fdf2e';
const CAPS = ['contacts', 'tasks', 'workspace', 'admin', 'admin.teams'];

function DemoProvider({ children }: { children: React.ReactNode }) {
  return (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={CAPS}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <TooltipProvider>{children}</TooltipProvider>
        </AchillesProvider>
      </AccessProvider>
    </QueryClientProvider>
  );
}

function StateProbe() {
  const wt = useWorkTeams();
  const { activeModule, contactsTab, tasks } = useAchilles();
  const contacts = useContactsStore();
  return (
    <output
      data-testid="state"
      data-page={wt.page ? `${wt.page.kind}:${wt.page.kind === 'team' ? `${wt.page.teamId}:${wt.page.tab}:${wt.page.openOnly}` : wt.page.context}` : ''}
      data-focus={wt.focus ?? ''}
      data-module={activeModule}
      data-contacts-tab={contactsTab}
      data-teams-directory={String(contacts.teamsDirectory)}
      data-links={wt.links.map((l) => `${l.context}|${l.teamId}|${l.responsibility}|${l.contactId}|${JSON.stringify(l.roles)}`).join(';')}
      data-contributors={wt.contributors.map((c) => `${c.context}|${c.userId}|${c.role}`).join(';')}
      data-product-projects={wt.focus?.startsWith('product:') ? wt.productProjects(wt.focus).join(',') : ''}
      data-task-teams={tasks.map((t) => `${t.title}=${t.teamId ?? ''}`).join(';')}
    />
  );
}

function SwitchUser({ userId, label }: { userId: string; label: string }) {
  const { switchCurrentUser } = useAchilles();
  return (
    <button type="button" onClick={() => switchCurrentUser(userId)}>
      {label}
    </button>
  );
}

function WorkSurface({ onCreateWork = () => {} }: { onCreateWork?: (defaults: { teamId?: string; projectId?: string; context?: ContextKey }) => void }) {
  const wt = useWorkTeams();
  return (
    <div>
      <TasksSidebarSection />
      <FocusSwitcher teams={wt} />
      {wt.page ? <WorkTeamsPage onCreateWork={onCreateWork} /> : <p data-testid="task-view">Task view</p>}
      <StateProbe />
    </div>
  );
}

const state = () => screen.getByTestId('state');

// The tests sign in as other people on the demo door, which the next test file shares.
afterEach(() => demoRuntime!.fetch.reset());

describe('WorkTeams sidebar and focus surfaces', () => {
  it('lists my teams, pins and unpins, opens team work, clears on normal navigation and browses People teams', async () => {
    const user = userEvent.setup();
    render(
      <DemoProvider>
        <WorkSurface />
      </DemoProvider>
    );
    expect(screen.getByText('My teams')).toBeTruthy();
    const engineering = screen.getByRole('button', { name: 'Engineering' });
    await user.click(screen.getByRole('button', { name: 'Pin Engineering' }));
    expect(screen.getByRole('button', { name: 'Unpin Engineering' }).getAttribute('aria-pressed')).toBe('true');
    await user.click(screen.getByRole('button', { name: 'Unpin Engineering' }));
    expect(screen.getByRole('button', { name: 'Pin Engineering' }).getAttribute('aria-pressed')).toBe('false');

    await user.click(engineering);
    expect(await screen.findByRole('tablist', { name: 'Views' })).toBeTruthy();
    expect(state().dataset.page).toStartWith('team:');
    expect(screen.getByRole('tab', { name: 'Table' })).toBeTruthy();
    // Intake, members and projects are no longer tabs: Intake is in the sidebar, the rest in the details panel.
    expectAbsent(screen.queryByRole('tab', { name: 'Intake' }));
    expectAbsent(screen.queryByRole('tab', { name: /Members/ }));
    await user.click(screen.getByRole('button', { name: 'Engineering details' }));
    const details = await screen.findByRole('complementary', { name: 'Engineering details' });
    expect(within(details).getByRole('region', { name: 'Members' }).textContent).toContain('Team lead');
    expect(within(details).getByRole('region', { name: 'Projects' })).toBeTruthy();
    await user.click(within(details).getByRole('button', { name: 'Close team details' }));
    await waitFor(() => expectAbsent(screen.queryByRole('complementary', { name: 'Engineering details' })));

    // The open team unfolds in the sidebar into Work and Intake.
    const unfolded = screen.getByRole('group', { name: 'Engineering' });
    expect(engineering.getAttribute('aria-expanded')).toBe('true');
    await user.click(within(unfolded).getByRole('button', { name: /^Work/ }));
    expect(within(unfolded).getByRole('button', { name: /^Work/ }).getAttribute('aria-current')).toBe('page');
    await user.click(within(unfolded).getByRole('button', { name: /^Intake/ }));
    expect(await screen.findByRole('region', { name: 'Engineering team inbox' })).toBeTruthy();
    expectAbsent(screen.queryByRole('tablist', { name: 'Views' }));
    expect(within(unfolded).getByRole('button', { name: /^Intake/ }).getAttribute('aria-current')).toBe('page');

    await user.click(screen.getByRole('button', { name: /^Today/ }));
    await waitFor(() => expectAbsent(screen.queryByRole('heading', { level: 1, name: 'Engineering' })));
    expect(state().dataset.page).toBe('');
    expect(screen.getByTestId('task-view')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Browse teams' }));
    expect(state().dataset.module).toBe('contacts');
    expect(state().dataset.contactsTab).toBe('teams');
    expect(state().dataset.teamsDirectory).toBe('true');
  }, 20000);

  it('folds and unfolds each team on its own, without folding the others', async () => {
    localStorage.removeItem('achilles.work.teamsUnfolded');
    const user = userEvent.setup();
    render(
      <DemoProvider>
        <WorkSurface />
      </DemoProvider>
    );
    const engineering = screen.getByRole('button', { name: 'Engineering' });
    const leadership = screen.getByRole('button', { name: 'Leadership' });
    await user.click(engineering);
    expect(await screen.findByRole('group', { name: 'Engineering' })).toBeTruthy();
    await user.click(leadership);
    expect(await screen.findByRole('group', { name: 'Leadership' })).toBeTruthy();
    expect(engineering.getAttribute('aria-expanded')).toBe('true');
    expect(within(screen.getByRole('group', { name: 'Engineering' })).getByRole('button', { name: /^Work/ }).getAttribute('aria-current')).toBeNull();

    // An unfolded team folds on click and the page stays where it is.
    await user.click(engineering);
    expectAbsent(screen.queryByRole('group', { name: 'Engineering' }));
    expect(engineering.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByRole('group', { name: 'Leadership' })).toBeTruthy();
    expect(within(screen.getByRole('group', { name: 'Leadership' })).getByRole('button', { name: /^Work/ }).getAttribute('aria-current')).toBe('page');
    localStorage.removeItem('achilles.work.teamsUnfolded');
  });

  it('opens a roster from focus, manages participation with validation and confirmed removal, and keeps read-only scopes read-only', async () => {
    const user = userEvent.setup();
    render(
      <DemoProvider>
        <WorkSurface />
      </DemoProvider>
    );

    await user.click(screen.getByRole('button', { name: 'All products & projects' }));
    await user.click(await screen.findByRole('button', { name: 'Open Teams for Q4 Launch' }));
    expect(await screen.findByRole('list', { name: 'Teams in Q4 Launch' })).toBeTruthy();
    expect(state().dataset.focus).toBe(Q4L);
    expect(screen.getByText('Release readiness')).toBeTruthy();
    expect(screen.getByText('Jordan Lee')).toBeTruthy();
    expect(screen.getByText('1 person')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'View Engineering roles' }));
    const roles = await screen.findByRole('dialog', { name: 'Engineering roles' });
    expect(within(roles).getByText('Engineering PIC · Contact')).toBeTruthy();
    expect(within(roles).getByRole('button', { name: /Jordan Lee/ })).toBeTruthy();
    await user.click(within(roles).getByRole('button', { name: 'Done' }));

    await user.click(screen.getByRole('button', { name: /^Add team$/ }));
    const addTeam = await screen.findByRole('dialog', { name: 'Add team' });
    expect(within(addTeam).getByRole('button', { name: 'Create new team' })).toBeTruthy();
    await user.type(within(addTeam).getByPlaceholderText('e.g. Campaign delivery'), 'Campaign delivery');
    await user.clear(within(addTeam).getByRole('textbox', { name: 'Role for Alex Morgan' }));
    await user.click(within(addTeam).getByRole('button', { name: 'Link team' }));
    expect((await within(addTeam).findByRole('alert')).textContent).toContain('Enter a role for the point of contact.');
    await user.type(within(addTeam).getByRole('textbox', { name: 'Role for Alex Morgan' }), 'Team lead');
    await user.click(within(addTeam).getByRole('button', { name: 'Link team' }));
    await waitFor(() => expectAbsent(screen.queryByRole('dialog', { name: 'Add team' })));
    expect(await screen.findByText('Campaign delivery')).toBeTruthy();
    expect(screen.getByText('Your role · Team lead')).toBeTruthy();

    await user.click(screen.getAllByRole('button', { name: 'Add person' })[0]);
    const addPerson = await screen.findByRole('dialog', { name: 'Add person' });
    await user.click(within(addPerson).getByRole('combobox', { name: 'Person' }));
    await user.click(await screen.findByRole('option', { name: /Maya Patel/ }));
    await user.type(within(addPerson).getByLabelText(/Role in Q4 Launch/), 'Legal reviewer');
    await user.click(within(addPerson).getByRole('button', { name: 'Add person' }));
    await waitFor(() => expectAbsent(screen.queryByRole('dialog', { name: 'Add person' })));
    expect(await screen.findByText('Legal reviewer')).toBeTruthy();
    expect(state().dataset.contributors).toContain(
      'project:cd2950df-214e-5dc4-9888-99cb2f27d926|784de967-6af3-5f40-9bb5-287dd2f528e8|Legal reviewer'
    );

    await user.click(screen.getByRole('button', { name: 'Edit Maya Patel contributor' }));
    const editPerson = await screen.findByRole('dialog', { name: 'Edit contributor' });
    await user.click(within(editPerson).getByRole('button', { name: 'Remove contributor' }));
    const confirmPerson = await screen.findByRole('dialog', { name: /Remove Maya Patel from Q4 Launch\?/ });
    expect(confirmPerson.textContent).toContain('Directory membership, access and ACL, assigned work and history stay unchanged.');
    await user.click(within(confirmPerson).getByRole('button', { name: 'Remove contributor' }));
    await waitFor(() => expectAbsent(screen.queryByText('Legal reviewer')));

    await user.click(screen.getByRole('button', { name: 'Edit Product & Design participation' }));
    const editLink = await screen.findByRole('dialog', { name: 'Edit participation' });
    await user.click(within(editLink).getByRole('button', { name: 'Remove team from context' }));
    const confirmLink = await screen.findByRole('dialog', { name: /Remove Product & Design from Q4 Launch\?/ });
    expect(confirmLink.textContent).toContain('access and ACL');
    await user.click(within(confirmLink).getByRole('button', { name: 'Remove team' }));
    await waitFor(() => expectAbsent(screen.queryByText('Campaign delivery')));
    expect(screen.getByText('Release readiness')).toBeTruthy();
  }, 30000);

  it('creates and links a minimal product, switches focus, and clears it', async () => {
    const user = userEvent.setup();
    render(
      <DemoProvider>
        <WorkSurface />
      </DemoProvider>
    );
    await user.click(screen.getByRole('button', { name: 'All products & projects' }));
    await user.click(await screen.findByRole('button', { name: 'New product' }));
    const dialog = await screen.findByRole('dialog', { name: 'New product' });
    await user.type(within(dialog).getByLabelText('Product name'), 'TokenHub');
    await user.click(within(dialog).getByRole('checkbox', { name: /Q4 Launch/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Create product' }));
    await waitFor(() => expectAbsent(screen.queryByRole('dialog', { name: 'New product' })));
    await waitFor(() => expect(state().dataset.focus).toStartWith('product:'));
    expect(state().dataset.productProjects).toBe('cd2950df-214e-5dc4-9888-99cb2f27d926');
    expect(screen.getAllByText('TokenHub').length).toBeGreaterThan(0);

    await user.click(screen.getByRole('button', { name: 'All products & projects' }));
    await user.click(await screen.findByRole('button', { name: 'Link projects to TokenHub' }));
    const link = await screen.findByRole('dialog', { name: 'Link projects' });
    expect((within(link).getByRole('checkbox', { name: /Q4 Launch/ }) as HTMLInputElement).checked).toBe(true);
    await user.click(within(link).getByRole('checkbox', { name: /Website Redesign/ }));
    await user.click(within(link).getByRole('button', { name: 'Save links' }));
    await waitFor(() => expect(state().dataset.productProjects).toContain('65ef2363-8c21-50e8-915d-a24e02fc13d6'));

    await user.click(screen.getByRole('button', { name: 'Clear focus' }));
    expect(state().dataset.focus).toBe('');
  }, 20000);

  it('hides team creation from people who may not create teams even when they can manage a roster', async () => {
    const user = userEvent.setup();
    render(
      <DemoProvider>
        <SwitchUser userId={JORDAN} label="Switch to Jordan" />
        <WorkSurface />
      </DemoProvider>
    );
    await user.click(screen.getByRole('button', { name: 'Switch to Jordan' }));
    expectAbsent(screen.queryByRole('button', { name: 'New team' }));
    await user.click(screen.getByRole('button', { name: 'All products & projects' }));
    await user.click(await screen.findByRole('button', { name: 'Open Teams for Q4 Launch' }));
    expect(await screen.findByRole('button', { name: 'Add team' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Add team' }));
    const addTeam = await screen.findByRole('dialog', { name: 'Add team' });
    expectAbsent(within(addTeam).queryByRole('button', { name: 'Create new team' }));
    expect(within(addTeam).getByRole('button', { name: 'Link team' })).toBeTruthy();
  }, 20000);

  it('hides roster writes on a scope the viewer cannot manage', async () => {
    const user = userEvent.setup();
    render(
      <DemoProvider>
        <SwitchUser userId={ELENA} label="Switch to Elena" />
        <WorkSurface />
      </DemoProvider>
    );
    await user.click(screen.getByRole('button', { name: 'Switch to Elena' }));
    await user.click(screen.getByRole('button', { name: 'All products & projects' }));
    await user.click(await screen.findByRole('button', { name: 'Open Teams for Q4 Launch' }));
    expect(await screen.findByText(/Read only/)).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Add team' }));
    expectAbsent(screen.queryByRole('button', { name: 'Add person' }));
    expectAbsent(screen.queryByRole('button', { name: /Edit .* participation/ }));
    expect(screen.getByText('Jordan Lee')).toBeTruthy();
  }, 20000);
});
