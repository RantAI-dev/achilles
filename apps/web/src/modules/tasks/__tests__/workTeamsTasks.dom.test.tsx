import { expectAbsent } from '../../../test/expectAbsent';
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../api/AccessProvider';
import { SEED_TASKS } from '../../../data/seedData';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { withWorkStructure } from '../../../demo/seedWorkStructure';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { ProjectScopeMenu } from '../../../components/layout/ProjectScopeMenu';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { TasksModule } from '../TasksModule';
import { TasksSidebarSection } from '../TasksSidebarSection';
import { pickProperty, propertyName } from '../registryWork/__tests__/pickProperty';
import { useWorkTeams } from '../workTeams/useWorkTeams';
import { setPeekMode } from '../workDetail/workPeek';

const ENGINEERING = 'abba459e-8f2d-5ac3-900c-5b961a21b6ff';
const PRODUCT_DESIGN = '43fb3d14-2c6c-594c-8efe-de00350e82e7';
const Q4L = 'project:cd2950df-214e-5dc4-9888-99cb2f27d926';
const CAPS = ['contacts', 'tasks', 'workspace', 'admin', 'admin.teams'];

function Probe() {
  const { tasks } = useAchilles();
  const wt = useWorkTeams();
  return (
    <output
      data-testid="task-probe"
      data-tasks={tasks.filter((t) => t.title === 'Partner brief').map((t) => `Partner brief=${t.teamId ?? ''}`).join(';')}
      data-focus={wt.focus ?? ''}
      data-page={wt.page ? `${wt.page.kind}:${wt.page.kind === 'team' ? `${wt.page.teamId}:${wt.page.tab}:${wt.page.openOnly}` : wt.page.context}` : ''}
    />
  );
}

function mountTasks() {
  window.history.replaceState(null, '', '/tasks');
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={CAPS}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <TooltipProvider>
            <div className="h-dvh flex">
              <TasksSidebarSection />
              <TasksModule />
              <ProjectScopeMenu />
            </div>
            <Probe />
          </TooltipProvider>
        </AchillesProvider>
      </AccessProvider>
    </QueryClientProvider>
  );
}

async function openTeamsRoster(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'All products & projects' }));
  await user.click(await screen.findByRole('button', { name: 'Focus and open Q4 Launch' }));
  expect(await screen.findByRole('heading', { level: 1, name: 'Q4 Launch' })).toBeTruthy();
  expect(screen.getByTestId('task-probe').dataset.focus).toBe(Q4L);
  await user.click(screen.getByRole('tab', { name: 'Teams' }));
  expect(await screen.findByRole('button', { name: 'Edit Engineering participation' })).toBeTruthy();
  expect(screen.getByRole('heading', { level: 1, name: 'Q4 Launch' })).toBeTruthy();
}

// The peek mode lives in the module as well as in storage, so each test starts from Side peek again.
afterEach(() => setPeekMode('side'));

describe('WorkTeams tasks integration', () => {
  it('opens team work in the peek mode picked from the team menu, back to the team', async () => {
    const user = userEvent.setup();
    mountTasks();
    await user.click(await screen.findByRole('button', { name: /^Engineering/ }));
    expect(await screen.findByRole('tablist', { name: 'Views' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Team options' }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Full page' }));
    const table = await screen.findByRole('table', { name: 'Engineering work' });
    // A row's title: the only button in a cell without an aria-label of its own.
    const title = within(table).getAllByRole('button').find((b) => b.closest('td') && !b.hasAttribute('aria-label'))!;
    await user.click(title);
    // Full page hides the list (only the class says so here) and puts the team first in the item's path.
    const item = await screen.findByRole('complementary', { name: /details$/ });
    await waitFor(() => expect(table.closest('.hidden') !== null).toBe(true));
    await user.click(within(item).getByRole('button', { name: 'Engineering' }));
    await waitFor(() => expectAbsent(screen.queryByRole('complementary', { name: /details$/ })));
    expect(table.closest('.hidden') === null).toBe(true);
  }, 20000);

  it('creates work with project and team defaults, assigns via details, and opens the filtered open work', async () => {
    const user = userEvent.setup();
    mountTasks();
    await openTeamsRoster(user);

    await user.click(screen.getByRole('button', { name: /Release readiness/ }));
    expect(await screen.findByRole('tablist', { name: 'Views' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'New work' }));
    const dialog = await screen.findByRole('dialog', { name: 'New work' });
    const projectSelect = within(dialog).getByLabelText('Project') as HTMLSelectElement;
    expect(projectSelect.selectedOptions[0]?.textContent).toContain('Q4 Launch');
    const teamSelect = within(dialog).getByLabelText('Team') as HTMLSelectElement;
    expect(teamSelect.selectedOptions[0]?.textContent).toContain('Engineering');
    await user.type(within(dialog).getByLabelText('Title'), 'Partner brief');
    await user.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expectAbsent(screen.queryByRole('dialog', { name: 'New work' })));
    expect(await screen.findByRole('button', { name: 'Partner brief' })).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('task-probe').dataset.tasks).toBe(`Partner brief=${ENGINEERING}`));
    expect(await screen.findByRole('complementary', { name: /details$/ })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Partner brief' }));
    const owningTeam = await screen.findByRole('combobox', { name: propertyName('Owning team') });
    expect(owningTeam.textContent).toContain('Engineering');
    await pickProperty(document, 'Owning team', 'Product & Design');
    await waitFor(() => expect(screen.getByTestId('task-probe').dataset.tasks).toBe(`Partner brief=${PRODUCT_DESIGN}`));
    await pickProperty(document, 'Owning team', 'No team');
    await waitFor(() => expect(screen.getByTestId('task-probe').dataset.tasks).toBe('Partner brief='));
    await pickProperty(document, 'Owning team', 'Engineering');
    await waitFor(() => expect(screen.getByTestId('task-probe').dataset.tasks).toBe(`Partner brief=${ENGINEERING}`));

    await user.click(screen.getByRole('button', { name: 'Engineering details' }));
    await user.click(within(await screen.findByRole('list', { name: 'Linked projects' })).getByRole('button', { name: /Q4 Launch/ }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Q4 Launch' })).toBeTruthy();
    const openWork = await screen.findByRole('button', { name: 'View open work for Engineering in Q4 Launch' });
    const seeded = withWorkStructure(SEED_TASKS).filter(
      (task) => `project:${task.projectId}` === Q4L && task.teamId === ENGINEERING && task.issueType !== 'epic' && !task.completed,
    ).length;
    expect(openWork.textContent).toContain(`${seeded + 1} open`);
    await user.click(openWork);
    expect(await screen.findByText('Open work only')).toBeTruthy();
    expect(screen.getByTestId('task-probe').dataset.page).toBe(`team:${ENGINEERING}:work:true`);
    expect(screen.getByRole('button', { name: 'Partner brief' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Show all work' }));
    expectAbsent(screen.queryByText('Open work only'));
  }, 30000);

  it('blocks removing a global team member while they hold a local role in a context', async () => {
    const user = userEvent.setup();
    mountTasks();
    await openTeamsRoster(user);
    await user.click(screen.getByRole('button', { name: 'Edit Engineering participation' }));
    const edit = await screen.findByRole('dialog', { name: 'Edit participation' });
    await user.type(within(edit).getByRole('textbox', { name: 'Role for Alex Morgan' }), 'Reviewer');
    await user.click(within(edit).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expectAbsent(screen.queryByRole('dialog', { name: 'Edit participation' })));

    await user.click(screen.getByRole('button', { name: /Release readiness/ }));
    await user.click(await screen.findByRole('button', { name: 'Engineering details' }));
    await user.click(screen.getByRole('button', { name: 'Manage members' }));
    const manage = await screen.findByRole('dialog', { name: 'Manage Team' });
    expect(manage.textContent).toContain('can change access to team Spaces');
    const alexRow = await within(manage).findByRole('button', { name: /Alex Morgan/ });
    await user.click(alexRow);
    await user.click(within(manage).getByRole('button', { name: 'Save Changes' }));
    expect((await within(manage).findByRole('alert')).textContent).toContain(
      'Reassign open work and context roles before removing a member.'
    );
    expect(screen.getByRole('dialog', { name: 'Manage Team' })).toBeTruthy();
  }, 30000);

  it('shows team members and contexts, and opens Manage members only for people who may manage the team', async () => {
    const user = userEvent.setup();
    mountTasks();
    await user.click(screen.getByRole('button', { name: /^Engineering/ }));
    expect(await screen.findByRole('tablist', { name: 'Views' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Engineering details' }));
    const members = await screen.findByRole('list', { name: 'Team members' });
    expect(within(members).getByText('Jordan Lee')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Manage members' }));
    expect(await screen.findByRole('dialog', { name: 'Manage Team' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Close dialog' }));
    const contexts = screen.getByRole('list', { name: 'Linked projects' });
    expect(within(contexts).getByRole('button', { name: /Q4 Launch/ })).toBeTruthy();
    expect(within(contexts).getByRole('button', { name: /Website Redesign/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Link project' })).toBeTruthy();
  }, 30000);
});
