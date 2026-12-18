import { describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../api/AccessProvider';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { TasksModule } from '../TasksModule';
import { TasksSidebarSection } from '../TasksSidebarSection';
import { useWorkTeams } from '../workTeams/useWorkTeams';

const ENGINEERING = 'abba459e-8f2d-5ac3-900c-5b961a21b6ff';
const PRODUCT_DESIGN = '43fb3d14-2c6c-594c-8efe-de00350e82e7';
const CAPS = ['contacts', 'tasks', 'workspace', 'admin', 'admin.teams'];

function Probe() {
  const { tasks } = useAchilles();
  const wt = useWorkTeams();
  return (
    <output
      data-testid="task-probe"
      data-tasks={tasks.filter((t) => t.title === 'Partner brief').map((t) => `Partner brief=${t.teamId ?? ''}`).join(';')}
      data-page={wt.page ? `${wt.page.kind}:${wt.page.kind === 'team' ? `${wt.page.teamId}:${wt.page.tab}:${wt.page.openOnly}` : wt.page.context}` : ''}
    />
  );
}

function mountTasks() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={CAPS}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <TooltipProvider>
            <TasksSidebarSection />
            <TasksModule />
            <Probe />
          </TooltipProvider>
        </AchillesProvider>
      </AccessProvider>
    </QueryClientProvider>
  );
}

describe('WorkTeams tasks integration', () => {
  it('creates work with project and team defaults, assigns via details, and opens the filtered open work', async () => {
    const user = userEvent.setup();
    mountTasks();
    await user.click(screen.getByRole('button', { name: 'All products & projects' }));
    await user.click(await screen.findByRole('button', { name: 'Open Teams for Q4 Launch' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Q4 Launch' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: /Release readiness/ }));
    expect(await screen.findByRole('tablist', { name: 'Team views' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'New task' }));
    const dialog = await screen.findByRole('dialog', { name: 'New Issue' });
    expect(within(dialog).getByRole('combobox', { name: 'Issue project' }).textContent).toContain('Q4 Launch');
    expect(within(dialog).getByRole('combobox', { name: 'Team' }).textContent).toContain('Engineering');
    await user.type(within(dialog).getByLabelText('Title'), 'Partner brief');
    await user.click(within(dialog).getByRole('button', { name: 'New Issue' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New Issue' })).toBeNull());
    expect(await screen.findByRole('button', { name: 'Partner brief' })).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('task-probe').dataset.tasks).toBe(`Partner brief=${ENGINEERING}`));

    await user.click(screen.getByRole('button', { name: 'Partner brief' }));
    const teamSelect = await screen.findByRole('combobox', { name: 'Team' });
    expect(teamSelect.textContent).toContain('Engineering');
    await user.click(teamSelect);
    await user.click(await screen.findByRole('option', { name: 'Product & Design' }));
    await waitFor(() => expect(screen.getByTestId('task-probe').dataset.tasks).toBe(`Partner brief=${PRODUCT_DESIGN}`));
    await user.click(screen.getByRole('combobox', { name: 'Team' }));
    await user.click(await screen.findByRole('option', { name: 'No team' }));
    await waitFor(() => expect(screen.getByTestId('task-probe').dataset.tasks).toBe('Partner brief='));
    await user.click(screen.getByRole('combobox', { name: 'Team' }));
    await user.click(await screen.findByRole('option', { name: 'Engineering' }));
    await waitFor(() => expect(screen.getByTestId('task-probe').dataset.tasks).toBe(`Partner brief=${ENGINEERING}`));

    await user.click(screen.getByRole('tab', { name: /Contexts/ }));
    await user.click(within(screen.getByRole('list', { name: 'Linked contexts' })).getByRole('button', { name: /Q4 Launch/ }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Q4 Launch' })).toBeTruthy();
    const openWork = await screen.findByRole('button', { name: 'View open work for Engineering in Q4 Launch' });
    expect(openWork.textContent).toContain('1 open');
    await user.click(openWork);
    expect(await screen.findByText('Open work only')).toBeTruthy();
    expect(screen.getByTestId('task-probe').dataset.page).toBe(`team:${ENGINEERING}:work:true`);
    expect(screen.getByRole('button', { name: 'Partner brief' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Show all work' }));
    expect(screen.queryByText('Open work only')).toBeNull();
  }, 30000);

  it('blocks removing a global team member while they hold a local role in a context', async () => {
    const user = userEvent.setup();
    mountTasks();
    await user.click(screen.getByRole('button', { name: 'All products & projects' }));
    await user.click(await screen.findByRole('button', { name: 'Open Teams for Q4 Launch' }));
    await user.click(await screen.findByRole('button', { name: 'Edit Engineering participation' }));
    const edit = await screen.findByRole('dialog', { name: 'Edit participation' });
    await user.type(within(edit).getByRole('textbox', { name: 'Role for Alex Morgan' }), 'Reviewer');
    await user.click(within(edit).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit participation' })).toBeNull());

    await user.click(screen.getByRole('button', { name: /Release readiness/ }));
    await user.click(await screen.findByRole('tab', { name: /Members/ }));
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
    expect(await screen.findByRole('tablist', { name: 'Team views' })).toBeTruthy();
    await user.click(screen.getByRole('tab', { name: /Members/ }));
    expect(screen.getByText('Directory members')).toBeTruthy();
    expect(screen.getByText('Jordan Lee')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Manage members' }));
    expect(await screen.findByRole('dialog', { name: 'Manage Team' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Close dialog' }));
    await user.click(screen.getByRole('tab', { name: /Contexts/ }));
    expect(await screen.findByText('Products & projects')).toBeTruthy();
    const contexts = screen.getByRole('list', { name: 'Linked contexts' });
    expect(within(contexts).getByRole('button', { name: /Q4 Launch/ })).toBeTruthy();
    expect(within(contexts).getByRole('button', { name: /Website Redesign/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Link context' })).toBeTruthy();
  }, 30000);
});
