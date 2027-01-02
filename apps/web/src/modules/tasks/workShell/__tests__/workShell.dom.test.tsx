import { expectAbsent } from '../../../../test/expectAbsent';
import { afterEach, describe, expect, it } from 'bun:test';
import React, { act } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../../api/AccessProvider';
import { CURRENT_USER_ID, SEED_PROJECTS, SEED_TASKS, SEED_USERS } from '../../../../data/seedData';
import { withWorkStructure } from '../../../../demo/seedWorkStructure';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { PHONE_QUERY } from '../../../../lib/phone';
import { AchillesProvider, useAchilles } from '../../../../store/AchillesContext';
import { AchillesShell } from '../../../../components/layout/AchillesShell';
import { ProjectScopeMenu } from '../../../../components/layout/ProjectScopeMenu';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { Providers } from '../../connectedWork/__tests__/harness';
import { TasksModule } from '../../TasksModule';
import { openNotificationTarget } from '../../../../lib/notifications/targetNav';
import { TasksSidebarSection } from '../../TasksSidebarSection';
import { WorkShell } from '../WorkShell';
import type { WorkTeamPageProps } from '../WorkTeamSlot';
import { visibleWorkItems } from '../useWorkSurface';

type App = ReturnType<typeof useAchilles>;
let app: App;

function Probe() {
  app = useAchilles();
  return null;
}

function mount(path = '/tasks') {
  window.history.replaceState(null, '', path);
  const view = render(
    <Providers>
      <Probe />
      <div className="h-dvh flex">
        <TasksSidebarSection />
        <WorkShell />
        <ProjectScopeMenu />
      </div>
    </Providers>,
  );
  return view;
}

const ready = async () => {
  await waitFor(() => expect(app.tasks.length).toBeGreaterThan(0), { timeout: 4000 });
};

const sidebar = () => screen.getByRole('navigation', { name: 'Work' });

async function openPicker(name = 'All products & projects') {
  fireEvent.click(screen.getByRole('button', { name }));
  return screen.findByLabelText('Find a product or project');
}

afterEach(() => {
  // Restore phone media in case a phone test changed it.
  window.matchMedia = realMatchMedia;
});

const realMatchMedia = window.matchMedia;

const Q4L = SEED_PROJECTS.find((project) => project.key === 'Q4L')!;
const visibleTaskId = SEED_TASKS.find(
  (task) =>
    task.assigneeId === CURRENT_USER_ID &&
    task.status !== 'triage' &&
    task.status !== 'declined' &&
    task.issueType !== 'epic',
)!.id;

describe('Work shell navigation, focus and views', () => {
  it('defaults to personal Today, filters All Work by the top focus and restores on clear', async () => {
    mount('/tasks');
    await ready();
    expect(await screen.findByRole('heading', { name: 'Today' })).toBeTruthy();
    const allButton = within(sidebar()).getByRole('button', { name: /^All Work/ });
    fireEvent.click(allButton);
    expect(await screen.findByRole('heading', { name: 'All Work' })).toBeTruthy();
    await waitFor(() => expect(document.querySelector('[data-work-count]')?.textContent).toMatch(/\d+ items?/));
    const before = Number(document.querySelector('[data-work-count]')!.textContent!.match(/\d+/)![0]);
    expect(before).toBeGreaterThan(1);

    const user = userEvent.setup();
    const input = await openPicker();
    await user.type(input, 'Q4 Launch');
    await user.keyboard('{Enter}');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Q4 Launch/ })).toBeTruthy(),
    );
    const expected = new Set(
      withWorkStructure(SEED_TASKS).filter((task) => task.projectId === Q4L.id).map((task) => task.id),
    ).size;
    await waitFor(() => expect(document.querySelector('[data-work-count]')?.textContent).toBe(`${expected} items`));

    // Clear focus from the top control; the list returns without moving location.
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear focus' })[0]!);
    await waitFor(() => expect(document.querySelector('[data-work-count]')?.textContent).toBe(`${before} items`));
    expect(screen.getByRole('heading', { name: 'All Work' })).toBeTruthy();
  }, 20000);

  it('creates a standalone product, keeps catalog when a project focus is chosen and browses projects', async () => {
    mount('/tasks?view=all');
    await ready();
    expect(await screen.findByRole('heading', { name: 'All Work' })).toBeTruthy();
    const user = userEvent.setup();
    await openPicker();
    fireEvent.click(screen.getByRole('button', { name: 'New product' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Product name'), { target: { value: 'Achilles' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create product' }));
    await waitFor(() => expect(app.teams.length).toBeGreaterThan(0));
    expect(await screen.findByRole('heading', { name: 'Achilles' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: /Feature catalog/ })).toBeTruthy();
    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));

    // Scoped product tabs open the real context hubs, never a global calendar.
    fireEvent.click(screen.getAllByRole('button', { name: 'Calendar' })[0]!);
    expect(await screen.findByRole('heading', { name: 'Calendar' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Show in My calendar/ })).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'Overview' })[0]!);
    expect(await screen.findByRole('heading', { name: 'Achilles' })).toBeTruthy();

    // Picking a project from a product page narrows focus but keeps the product catalog open.
    const input = await openPicker('Achilles');
    await user.type(input, 'Q4 Launch');
    fireEvent.click(screen.getByRole('button', { name: 'Focus on Q4 Launch' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Q4 Launch/ })).toBeTruthy());
    expect(screen.getByRole('heading', { name: 'Achilles' })).toBeTruthy();
    expect(screen.getByText('Product strategy')).toBeTruthy();
    expect(screen.getByText(/Full detail/)).toBeTruthy();

    // The focus shortcut opens the catalog for the focused product; Portfolio keeps all projects.
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear focus' })[0]!);
    fireEvent.click(within(sidebar()).getByRole('button', { name: /^Portfolio/ }));
    expect(await screen.findByRole('heading', { name: 'Portfolio' })).toBeTruthy();
    expect(await screen.findByText('Q4 Launch')).toBeTruthy();
  }, 30000);

  it('creates a standalone project from the picker and opens its standalone overview', async () => {
    mount('/tasks?view=all');
    await ready();
    expect(await screen.findByRole('heading', { name: 'All Work' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'All products & projects' }));
    fireEvent.click(await screen.findByRole('button', { name: 'New project' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Project name'), { target: { value: 'Standalone Launch' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create project' }));
    await waitFor(() => expect(app.projects.some((project) => project.name === 'Standalone Launch')).toBe(true));
    const created = app.projects.find((project) => project.name === 'Standalone Launch')!;
    expect(app.teams.some((team) => team.name === 'Standalone Launch')).toBe(false);
    expect(await screen.findByRole('heading', { name: 'Standalone Launch' })).toBeTruthy();
    await waitFor(() => expect(window.location.search).toContain(`project=${created.id}`));
    expect(screen.getByText('Independent')).toBeTruthy();
  }, 30000);

  it('opens a project from the picker arrow, switches to classic board/backlog and back', async () => {
    mount('/tasks?view=all');
    await ready();
    expect(await screen.findByRole('heading', { name: 'All Work' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'All products & projects' }));
    const arrow = await screen.findByRole('button', { name: 'Focus and open Q4 Launch' });
    fireEvent.click(arrow);
    expect(await screen.findByRole('heading', { name: 'Q4 Launch' })).toBeTruthy();
    await waitFor(() => expect(window.location.search).toContain(`project=${Q4L.id}`));
    expect(app.activeProjectScope).toBe(Q4L.id);

    fireEvent.click(screen.getByRole('tab', { name: 'Work' }));
    const classic = await screen.findByRole('button', { name: /Sprints & backlog/ });
    fireEvent.click(classic);
    expect(await screen.findByRole('button', { name: 'Board' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Backlog' })).toBeTruthy();
    expect(screen.getByText('Sprint 8')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Backlog' }));
    expect((await screen.findAllByRole('button', { name: /Sprint 9/ })).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: /Overview/ }));
    expect(await screen.findByRole('tab', { name: 'Overview' })).toBeTruthy();
  }, 30000);
});

describe('Work item inspector, routes and phone', () => {
  it('opens /tasks?item= from the URL with WorkInspector links, dismisses and handles back/forward', async () => {
    mount(`/tasks?item=${visibleTaskId}`);
    await ready();
    const task = SEED_TASKS.find((row) => row.id === visibleTaskId)!;
    const aside = await screen.findByRole('complementary', { name: `${task.key} details` });
    expect(within(aside).getByRole('region', { name: 'Linked resources' })).toBeTruthy();
    fireEvent.click(within(aside).getByRole('button', { name: 'Add product' }));
    expect((await within(aside).findAllByText('Product context')).length).toBeGreaterThan(0);
    expect(within(aside).getByLabelText('Title')).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expectAbsent(screen.queryByRole('complementary', { name: `${task.key} details` })));
    await waitFor(() => expect(window.location.search).toContain('view=all'));

    // Open from All Work, then simulate browser back and forward.
    const row = await screen.findByRole('button', { name: task.title });
    fireEvent.click(row);
    await waitFor(() => expect(window.location.search).toBe(`?item=${visibleTaskId}`));
    expect(screen.getByRole('complementary', { name: `${task.key} details` })).toBeTruthy();
    const itemUrl = `/tasks?item=${visibleTaskId}`;
    act(() => {
      window.history.replaceState(null, '', '/tasks?view=all');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await waitFor(() => expectAbsent(screen.queryByRole('complementary', { name: `${task.key} details` })));
    act(() => {
      window.history.replaceState(null, '', itemUrl);
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(await screen.findByRole('complementary', { name: `${task.key} details` })).toBeTruthy();
  }, 30000);

  it('shows a safe unavailable panel for an inaccessible or unknown item link', async () => {
    mount('/tasks?item=missing-item');
    await ready();
    expect(await screen.findByRole('heading', { name: 'Work item unavailable' })).toBeTruthy();
    expect(screen.getByText(/No details are shown/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back to Work' }));
    await waitFor(() => expectAbsent(screen.queryByRole('heading', { name: 'Work item unavailable' })));
    expect(window.location.search).toContain('view=all');
  }, 20000);

  it('keeps the project sections around its Teams page', async () => {
    mount('/tasks?roster=project:cd2950df-214e-5dc4-9888-99cb2f27d926');
    await ready();
    const sections = await screen.findByRole('navigation', { name: 'Q4 Launch sections' });
    expect(within(sections).getByRole('button', { name: 'Teams' }).getAttribute('aria-current')).toBe('page');
    fireEvent.click(within(sections).getByRole('button', { name: 'Controls' }));
    expect((await screen.findByRole('tab', { name: 'Controls' })).getAttribute('aria-selected')).toBe('true');
  }, 20000);

  it('opens team Intake from the sidebar with the shared queue and returns to Work', async () => {
    mount('/tasks?view=all');
    await ready();
    const teamSection = await screen.findByRole('region', { name: 'My teams' });
    const teamButton = within(teamSection)
      .getAllByRole('button')
      .find((button) => button.textContent !== 'Browse teams')!;
    fireEvent.click(teamButton);
    const unfolded = await within(teamSection).findByRole('group');
    fireEvent.click(within(unfolded).getByRole('button', { name: /^Intake/ }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Intake' })).toBeTruthy();
    expect(document.querySelectorAll('section[aria-label$="team inbox"]').length).toBeGreaterThan(0);
    fireEvent.click(within(sidebar()).getByRole('button', { name: /^All Work/ }));
    expect(await screen.findByRole('heading', { name: 'All Work' })).toBeTruthy();
  }, 20000);

  it('opens a work item full screen on a phone and returns with browser back', async () => {
    window.matchMedia = ((query: string) =>
      ({
        matches: query === PHONE_QUERY,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList) as typeof window.matchMedia;
    mount('/tasks?view=all');
    await ready();
    const task = SEED_TASKS.find((row) => row.id === visibleTaskId)!;
    const row = await screen.findByRole('button', { name: task.title });
    expect(row.closest('[role="treegrid"][aria-label="Work items"]')).toBeTruthy();
    fireEvent.click(row);
    const page = await waitFor(() => {
      const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label$="details"]');
      expect(dialog).toBeTruthy();
      return dialog!;
    });
    expect(within(page).getByLabelText('Title')).toBeTruthy();
    // One way back on a phone: the page's Back, not a second close button in the panel.
    expect(within(page).getByRole('button', { name: 'Close details' }).className).toContain('hidden');
    fireEvent.click(within(page).getByRole('button', { name: 'Add product' }));
    expect((await within(page).findAllByText('Product context')).length).toBeGreaterThan(0);
    fireEvent.click(within(page).getByRole('button', { name: 'Back to Work' }));
    await act(() => new Promise((resolve) => setTimeout(resolve, 400)));
    expectAbsent(document.querySelector('[role="dialog"][aria-label$="details"]'));
  }, 25000);
});

describe('Work slots and disabled boundary', () => {
  it('lets the lead mount a dedicated Teams UI through the exported teams.page slot', async () => {
    const renderTeamPage = ({ page, onClose }: WorkTeamPageProps) => (
      <div className="flex h-full flex-1 flex-col items-center justify-center gap-2 bg-background">
        <h1>Dedicated Teams UI · {page.kind}</h1>
        <button type="button" onClick={onClose}>
          Leave team page
        </button>
      </div>
    );
    window.history.replaceState(null, '', '/tasks?view=all');
    render(
      <Providers>
        <Probe />
        <TasksSidebarSection />
        <WorkShell renderTeamPage={renderTeamPage} />
      </Providers>,
    );
    await ready();
    const teamSection = await screen.findByRole('region', { name: 'My teams' });
    const teamButton = within(teamSection)
      .getAllByRole('button')
      .find((button) => button.textContent !== 'Browse teams')!;
    fireEvent.click(teamButton);
    expect(await screen.findByRole('heading', { name: 'Dedicated Teams UI · team' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Leave team page' }));
    expect(await screen.findByRole('heading', { name: 'All Work' })).toBeTruthy();
  }, 20000);

  it('mounts inside the real shell with the Work sidebar, focus picker and personal Today', async () => {
    window.history.replaceState(null, '', '/tasks');
    render(
      <Providers>
        <Probe />
        <AchillesShell />
      </Providers>,
    );
    await waitFor(() => expect(app.tasks.length).toBeGreaterThan(0), { timeout: 4000 });
    expect(await screen.findByRole('heading', { name: 'Today' }, { timeout: 8000 })).toBeTruthy();
    expect(within(screen.getByRole('navigation', { name: 'Work' })).getByRole('button', { name: /^All Work/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'All products & projects' })).toBeTruthy();
    expect(screen.getByText('Work', { selector: 'span[aria-current="page"]' })).toBeTruthy();
  }, 20000);

  it('shows a disabled Work boundary when the server denies Work', () => {
    window.history.replaceState(null, '', '/tasks');
    render(
      <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={[]} migrated={['tasks']}>
        <TasksModule />
      </AccessProvider>,
    );
    expect(screen.getByRole('heading', { name: 'Work' })).toBeTruthy();
    expect(screen.getByText(/Nothing was loaded from the server/)).toBeTruthy();
    expectAbsent(screen.queryByText(/\d+ items?/));
  });
});

describe('Work permissions and focus filtering', () => {
  it('shows a guest only their invited private project and items, and hides uninvited private projects', async () => {
    const guest = SEED_USERS.find((user) => user.orgRole === 'guest')!;
    const pilot = SEED_PROJECTS.find((project) => project.name === 'Enterprise Pilot')!;
    const guestSource = {
      id: `work-as-${guest.id}`,
      mode: 'api' as const,
      loadInitialSnapshot: () => ({
        ...seedWorkspaceDataSource.loadInitialSnapshot(),
        defaultUserId: guest.id,
      }),
    };
    window.history.replaceState(null, '', '/tasks?view=all');
    const first = render(
      <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={['contacts']}>
        <AchillesProvider dataSource={guestSource}>
          <TooltipProvider>
            <Probe />
            <TasksSidebarSection />
            <WorkShell />
          </TooltipProvider>
        </AchillesProvider>
      </AccessProvider>,
    );
    await waitFor(() => expect(app.currentUser.id).toBe(guest.id));
    expect(await screen.findByRole('heading', { name: 'All Work' })).toBeTruthy();
    const visibleItems = visibleWorkItems(guest, app.tasks, app.projects, app.teams);
    const pilotItems = visibleItems.filter((task) => task.projectId === pilot.id);
    expect(pilotItems.length).toBe(2);
    expect(visibleItems.every((task) => !task.projectId || task.projectId === pilot.id)).toBe(true);
    await waitFor(() => expect(document.querySelector('[data-work-count]')?.textContent).toBe(`${visibleItems.length} items`));
    first.unmount();

    // A guest who is not a member of Enterprise Pilot sees nothing of it.
    const outsiderId = 'outsider-guest-id';
    const outsiderSource = {
      id: `work-as-${outsiderId}`,
      mode: 'api' as const,
      loadInitialSnapshot: () => {
        const snap = seedWorkspaceDataSource.loadInitialSnapshot();
        return {
          ...snap,
          users: [...snap.users, { ...guest, id: outsiderId, name: 'Outside Guest', email: 'outside@example.com' }],
          defaultUserId: outsiderId,
        };
      },
    };
    window.history.replaceState(null, '', '/tasks?view=all');
    render(
      <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={['contacts']}>
        <AchillesProvider dataSource={outsiderSource}>
          <TooltipProvider>
            <Probe />
            <TasksSidebarSection />
            <WorkShell />
          </TooltipProvider>
        </AchillesProvider>
      </AccessProvider>,
    );
    await waitFor(() => expect(app.currentUser.id).toBe(outsiderId));
    expect(await screen.findByRole('heading', { name: 'All Work' })).toBeTruthy();
    await waitFor(() => expect(document.querySelector('[data-work-count]')?.textContent).toBe('0 items'));
    expectAbsent(screen.queryByText(pilotItems[0]!.title));
    expectAbsent(screen.queryByText(pilotItems[1]!.title));
  }, 20000);

  it('opens a work_item notification in WorkShell and shows an unavailable panel when inaccessible', async () => {
    window.history.replaceState(null, '', '/tasks?view=all');
    render(
      <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={['contacts']}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <TooltipProvider>
            <Probe />
            <WorkShell />
          </TooltipProvider>
        </AchillesProvider>
      </AccessProvider>,
    );
    await waitFor(() => expect(app.tasks.length).toBeGreaterThan(0));
    const visible = visibleWorkItems(app.currentUser, app.tasks, app.projects, app.teams)[0]!;

    act(() => {
      openNotificationTarget(
        {
          kind: 'work_assigned',
          isRestricted: false,
          target: { type: 'work_item', id: visible.id, parentId: null },
        },
        () => {},
      );
    });
    expect(await screen.findByDisplayValue(visible.title)).toBeTruthy();

    act(() => {
      openNotificationTarget(
        {
          kind: 'work_comment',
          isRestricted: false,
          target: { type: 'work_item', id: 'missing-work-item-id', parentId: null },
        },
        () => {},
      );
    });
    expect(await screen.findByRole('heading', { name: 'Work item unavailable' })).toBeTruthy();
    expect(screen.getByText(/no longer accessible/i)).toBeTruthy();
  }, 20000);

  it('syncs project and product focus with activeProjectScope, truthful titles, and Edit project in demo mode', async () => {
    mount('/tasks?view=all');
    await ready();
    const trigger = screen.getByRole('button', { name: 'All products & projects' });
    expect(trigger.getAttribute('title')).toContain('Workspace, Copilot & Search by project');

    // Focus a project: activeProjectScope updates and Edit project calls openEditProjectDialog.
    fireEvent.click(trigger);
    expect(await screen.findByRole('button', { name: `Edit ${Q4L.name}` })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: `Focus on ${Q4L.name}` }));
    await waitFor(() => expect(app.activeProjectScope).toBe(Q4L.id));
    expect(screen.getByRole('button', { name: Q4L.name }).getAttribute('title')).toContain('Workspace');

    // Create and focus a product: activeProjectScope clears and title does not claim Workspace/Copilot/Search.
    fireEvent.click(screen.getByRole('button', { name: Q4L.name }));
    fireEvent.click(await screen.findByRole('button', { name: 'New product' }));
    const productDialog = await screen.findByRole('dialog');
    fireEvent.change(within(productDialog).getByLabelText('Product name'), { target: { value: 'Suite One' } });
    fireEvent.click(within(productDialog).getByRole('button', { name: 'Create product' }));
    await waitFor(() => expect(app.activeProjectScope).toBeNull());
    const productTrigger = await screen.findByRole('button', { name: 'Suite One' });
    expect(productTrigger.getAttribute('title')).not.toMatch(/Workspace|Copilot|Search/);

    // Edit project action opens the edit project dialog state.
    fireEvent.click(productTrigger);
    fireEvent.click(await screen.findByRole('button', { name: `Edit ${Q4L.name}` }));
    await waitFor(() => {
      expect(app.projectDialogState.open).toBe(true);
      expect(app.projectDialogState.mode).toBe('edit');
      expect(app.projectDialogState.projectId).toBe(Q4L.id);
    });
  }, 30000);

  it('keeps unsent comments isolated per item and preserves the active tab when switching items', async () => {
    mount(`/tasks?project=${Q4L.id}&tab=work`);
    await ready();
    const projectTasks = app.tasks.filter((t) => t.projectId === Q4L.id && t.issueType !== 'epic');
    expect(projectTasks.length).toBeGreaterThanOrEqual(2);
    const [first, second] = projectTasks;

    fireEvent.click(await screen.findByRole('button', { name: first.title }));
    const firstAside = await screen.findByRole('complementary', { name: `${first.key} details` });
    const firstComment = within(firstAside).getByLabelText('Comment') as HTMLTextAreaElement;
    fireEvent.change(firstComment, { target: { value: 'Draft only for first item' } });
    expect(firstComment.value).toBe('Draft only for first item');

    // Switch to second item: unsent comment must not carry over, and the Work tab stays open.
    fireEvent.click(screen.getByRole('button', { name: second.title }));
    const secondAside = await screen.findByRole('complementary', { name: `${second.key} details` });
    expect((within(secondAside).getByLabelText('Comment') as HTMLTextAreaElement).value).toBe('');
    expect(screen.getByRole('tab', { name: 'Work' }).getAttribute('aria-selected')).toBe('true');

    // Return to first item: its own unsent draft is still intact.
    fireEvent.click(screen.getByRole('button', { name: first.title }));
    const returnedAside = await screen.findByRole('complementary', { name: `${first.key} details` });
    expect((within(returnedAside).getByLabelText('Comment') as HTMLTextAreaElement).value).toBe(
      'Draft only for first item',
    );
  }, 30000);

  it('syncs the scope label on Back and Forward after Focus and open, while preserving full-detail focus', async () => {
    const secondProject = SEED_PROJECTS.find((project) => project.id !== Q4L.id && project.status !== 'archived')!;
    mount('/tasks?view=all');
    await ready();

    // Focus and open project A, then project B.
    fireEvent.click(screen.getByRole('button', { name: 'All products & projects' }));
    fireEvent.click(await screen.findByRole('button', { name: `Focus and open ${Q4L.name}` }));
    expect(await screen.findByRole('heading', { name: Q4L.name })).toBeTruthy();
    const stateA = window.history.state;
    const urlA = window.location.pathname + window.location.search;

    fireEvent.click(screen.getByRole('button', { name: Q4L.name }));
    fireEvent.click(await screen.findByRole('button', { name: `Focus and open ${secondProject.name}` }));
    expect(await screen.findByRole('heading', { name: secondProject.name })).toBeTruthy();
    const stateB = window.history.state;
    const urlB = window.location.pathname + window.location.search;

    // Back returns to project A with header scope label A.
    act(() => {
      window.history.replaceState(stateA, '', urlA);
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(await screen.findByRole('heading', { name: Q4L.name })).toBeTruthy();
    await waitFor(() => expect(app.activeProjectScope).toBe(Q4L.id));
    expect(screen.getByRole('button', { name: Q4L.name })).toBeTruthy();
    expectAbsent(screen.queryByText(/Full detail · Focus remains/));

    // Forward returns to project B with header scope label B.
    act(() => {
      window.history.replaceState(stateB, '', urlB);
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(await screen.findByRole('heading', { name: secondProject.name })).toBeTruthy();
    await waitFor(() => expect(app.activeProjectScope).toBe(secondProject.id));
    expect(screen.getByRole('button', { name: secondProject.name })).toBeTruthy();

    // Opening A in full detail without changing focus leaves the scope label on B.
    act(() => {
      window.history.pushState(null, '', urlA);
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(await screen.findByRole('heading', { name: Q4L.name })).toBeTruthy();
    expect(app.activeProjectScope).toBe(secondProject.id);
    expect(screen.getByText(`Full detail · Focus remains ${secondProject.name}`)).toBeTruthy();
  }, 30000);
});
