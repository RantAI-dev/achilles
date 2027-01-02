import { afterEach, describe, expect, it } from 'bun:test';
import { expectAbsent } from '../../../test/expectAbsent';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../api/AccessProvider';
import { demoRuntime } from '../../../api/demoRuntime';
import { CURRENT_USER_ID } from '../../../data/seedData';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { PHONE_QUERY } from '../../../lib/phone';
import { resetAllStores } from '../../../store/resetRegistry';
import { installBrowserHistory, type BrowserHistory } from '../../../test/browserHistory';
import { TasksModule } from '../TasksModule';
import { TasksSidebarSection } from '../TasksSidebarSection';
import { useWorkTeams } from '../workTeams/useWorkTeams';
import type { WorkView } from '../workShell/myWorkViews';

const ENGINEERING = 'abba459e-8f2d-5ac3-900c-5b961a21b6ff';
const CAPS = ['contacts', 'tasks', 'workspace', 'admin', 'admin.teams'];
const originalMatchMedia = window.matchMedia;
let browser: BrowserHistory | null = null;

function setPhone(phone: boolean) {
  window.matchMedia = ((query: string) =>
    ({
      matches: query === PHONE_QUERY ? phone : false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList);
}

type Control = { app?: ReturnType<typeof useAchilles>; teams?: ReturnType<typeof useWorkTeams> };

function Probe({ control }: { control: Control }) {
  control.app = useAchilles();
  control.teams = useWorkTeams();
  const page = control.teams.page;
  return <output data-testid="page" data-page={page?.kind === 'team' ? `team:${page.teamId}` : page ? page.kind : ''} />;
}

/** Saves the team's views before mount, the way a reload finds them. */
function saveViews(views: WorkView[]) {
  localStorage.setItem(`achilles.teamWork.views.${CURRENT_USER_ID}.${ENGINEERING}`, JSON.stringify({ views, current: views[0].id }));
}

function mountTasks() {
  const control: Control = {};
  window.history.replaceState(null, '', '/tasks');
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={CAPS}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <TooltipProvider>
            <div className="h-dvh flex">
              <TasksSidebarSection />
              <TasksModule />
            </div>
            <Probe control={control} />
          </TooltipProvider>
        </AchillesProvider>
      </AccessProvider>
    </QueryClientProvider>
  );
  return control;
}

async function openEngineering(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: /^Engineering/ }));
  await waitFor(() => expect(screen.getByTestId('page').dataset.page).toBe(`team:${ENGINEERING}`));
}

const engineeringWork = (control: Control) => control.teams!.work(ENGINEERING, null, false);
const view = (patch: Partial<WorkView>): WorkView => ({ id: 'v1', name: 'Mine', type: 'table', projectId: null, group: 'due', ...patch });

afterEach(() => {
  cleanup();
  browser?.restore();
  browser = null;
  window.matchMedia = originalMatchMedia;
  resetAllStores();
  localStorage.clear();
  demoRuntime!.fetch.reset();
});

describe('Team views', () => {
  it('lists only the view project, and gives new work that project', async () => {
    // A first mount finds a project with part of the team's work.
    const probe = mountTasks();
    const work = engineeringWork(probe);
    const counts = new Map<string, number>();
    for (const task of work) if (task.projectId) counts.set(task.projectId, (counts.get(task.projectId) ?? 0) + 1);
    const projectId = [...counts.keys()].find((id) => counts.get(id)! < work.length)!;
    const project = probe.app!.projects.find((p) => p.id === projectId)!;
    cleanup();

    saveViews([view({ projectId })]);
    const user2 = userEvent.setup();
    mountTasks();
    await openEngineering(user2);
    const table = await screen.findByRole('table', { name: 'Engineering work' });
    const outside = work.filter((t) => t.projectId !== projectId).map((t) => t.title);
    const inside = work.filter((t) => t.projectId === projectId).map((t) => t.title);
    await waitFor(() => expect(table.textContent).toContain(inside[0]));
    expect(outside.some((title) => table.textContent?.includes(title))).toBe(false);

    await user2.click(screen.getByRole('button', { name: 'New work' }));
    const dialog = await screen.findByRole('dialog', { name: 'New work' });
    expect((within(dialog).getByLabelText('Project') as HTMLSelectElement).selectedOptions[0]?.textContent).toContain(project.name);
  }, 20000);

  it('stops filtering when the saved project is gone', async () => {
    const user = userEvent.setup();
    saveViews([view({ projectId: 'gone-project' })]);
    const control = mountTasks();
    await openEngineering(user);
    const table = await screen.findByRole('table', { name: 'Engineering work' });
    const open = engineeringWork(control).find((t) => !t.completed && t.status !== 'done' && t.issueType !== 'epic')!;
    await waitFor(() => expect(table.textContent).toContain(open.title));
    expect(screen.getByRole('button', { name: 'Project: All projects' })).toBeTruthy();
  }, 20000);

  it('keeps epics off the calendar', async () => {
    const user = userEvent.setup();
    saveViews([view({ type: 'calendar', name: 'Month' })]);
    const control = mountTasks();
    await openEngineering(user);
    const epic = engineeringWork(control).find((t) => t.issueType === 'epic')!;
    // Due this month, so only the rule keeps it off the grid.
    const today = new Date();
    const iso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    let moved = false;
    act(() => {
      moved = control.app!.updateTask(epic.id, { dueDate: iso });
    });
    expect(moved).toBe(true);
    const calendar = await screen.findByRole('region', { name: 'Engineering calendar' });
    expect(calendar.textContent?.includes(epic.title)).toBe(false);
  }, 20000);

  it('returns to the team when Back closes an item opened on a phone', async () => {
    setPhone(true);
    browser = installBrowserHistory('/tasks');
    const user = userEvent.setup();
    const control = mountTasks();
    await openEngineering(user);
    const item = engineeringWork(control).find((t) => !t.completed && t.status !== 'done' && t.issueType !== 'epic')!;
    await user.click((await screen.findAllByText(item.title))[0]);
    expect(await screen.findByRole('button', { name: /^Back to / })).toBeTruthy();
    await browser.back();
    await waitFor(() => expectAbsent(screen.queryByRole('button', { name: /^Back to / })));
    expect(screen.getByTestId('page').dataset.page).toBe(`team:${ENGINEERING}`);
    expect(screen.getByRole('button', { name: 'Engineering details' })).toBeTruthy();
  }, 20000);
});
