import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import type { ApiConfig } from '../../../api/config';
import { createAppRuntime } from '../../../api/runtime';
import { RuntimeProvider, useRuntimeActions } from '../../../api/RuntimeProvider';
import { API_ONLY, envelope, tick } from '../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import usersFixture from '../../../demo/fixtures/users.json';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { expectAbsent } from '../../../test/expectAbsent';
import type { TaskItem, TaskProject } from '../../../types/achilles';
import type { WorkspaceDataSource, WorkspaceSnapshot } from '../../../data/dataSource';
import { todayIsoLocal } from '../../tasks/serverWork/items/labels';
import { useServerNavigation } from '../../tasks/serverWork/navigation';
import { useWorkTeams } from '../../tasks/workTeams/useWorkTeams';
import { HomeModule } from '../HomeModule';

const personaId = (email: string) => usersFixture.find((u) => u.email === email)!.id;
const ALEX_ID = personaId('alex@rantai.test');
const JORDAN_ID = personaId('jordan@rantai.test');
const Q4_LAUNCH_ID = 'cd2950df-214e-5dc4-9888-99cb2f27d926';
const WEBSITE_ID = '65ef2363-8c21-50e8-915d-a24e02fc13d6';
const ORG_ID = seedWorkspaceDataSource.loadInitialSnapshot().organization.id;
const HIDDEN_PROJECT_ID = '11111111-1111-5111-8111-111111111111';
const ARCHIVED_PROJECT_ID = '22222222-2222-5222-8222-222222222222';

function task(overrides: Partial<TaskItem> & { id: string; title: string }): TaskItem {
  return {
    completed: false,
    status: 'todo',
    dueDate: '2026-12-01',
    bucket: 'today',
    priority: 'medium',
    sourceType: 'personal',
    sourceLabel: 'Personal To-Do',
    sourceModule: 'tasks',
    assigneeId: ALEX_ID,
    ...overrides,
  };
}

function project(overrides: Partial<TaskProject> & { id: string; key: string; name: string }): TaskProject {
  return {
    color: '#4C8DFF',
    description: '',
    leadId: JORDAN_ID,
    memberIds: [JORDAN_ID],
    visibility: 'company',
    status: 'active',
    ...overrides,
  };
}

function demoDataSource(): WorkspaceDataSource {
  const snapshot: WorkspaceSnapshot = seedWorkspaceDataSource.loadInitialSnapshot();
  snapshot.projects = [
    ...snapshot.projects,
    project({ id: HIDDEN_PROJECT_ID, key: 'PRIV', name: 'Hidden Private', visibility: 'private' }),
    project({ id: ARCHIVED_PROJECT_ID, key: 'OLD', name: 'Archived Project', status: 'archived' }),
  ];
  snapshot.tasks = [
    task({
      id: 'visible-today',
      key: 'Q4L-901',
      title: 'Visible today task',
      projectId: Q4_LAUNCH_ID,
      dueDate: '2026-12-01',
    }),
    task({
      id: 'other-project',
      key: 'WEB-902',
      title: 'Other project task',
      projectId: WEBSITE_ID,
      dueDate: '2026-12-02',
    }),
    task({
      id: 'hidden-private',
      key: 'PRIV-903',
      title: 'Hidden private task',
      projectId: HIDDEN_PROJECT_ID,
      dueDate: '2026-12-01',
    }),
    task({
      id: 'archived-project',
      key: 'OLD-904',
      title: 'Archived project task',
      projectId: ARCHIVED_PROJECT_ID,
      dueDate: '2026-12-01',
    }),
    task({
      id: 'epic-task',
      key: 'Q4L-905',
      title: 'Epic task',
      projectId: Q4_LAUNCH_ID,
      dueDate: '2026-12-01',
      issueType: 'epic',
    }),
    task({
      id: 'jordan-task',
      key: 'Q4L-906',
      title: 'Jordan task',
      projectId: Q4_LAUNCH_ID,
      dueDate: '2026-12-01',
      assigneeId: JORDAN_ID,
    }),
  ];
  return {
    ...seedWorkspaceDataSource,
    id: 'home-work-scope-test',
    loadInitialSnapshot: () => snapshot,
  };
}

function baseProviders(node: ReactNode, dataSource: WorkspaceDataSource) {
  const demo = createDemoRuntime();
  demo.fetch.setActingUser(ALEX_ID);
  const runtime = createAppRuntime({ mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' }, demo);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={[]} migrated={[]}>
          <AchillesProvider dataSource={dataSource}>
            <TooltipProvider>{node}</TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>,
  );
}

function apiProviders(
  runtime: ReturnType<typeof createAppRuntime>,
  capabilities: string[],
  dataSource: WorkspaceDataSource,
  node: ReactNode,
  queryClient: QueryClient,
) {
  return render(
    <QueryClientProvider client={queryClient}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={capabilities} migrated={capabilities}>
          <AchillesProvider dataSource={dataSource}>
            <TooltipProvider>{node}</TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>,
  );
}

function summaryResponse(overrides: Record<string, unknown> = {}) {
  return {
    id: 'api-task-a',
    key: 'WRK-901',
    title: 'API task A',
    typeKey: 'task',
    category: 'todo',
    priority: 'high',
    projectId: null,
    teamId: null,
    parentId: null,
    assigneeId: ALEX_ID,
    reporterId: ALEX_ID,
    startOn: null,
    dueOn: '2026-12-01',
    publishOn: null,
    publishedAt: null,
    labels: [],
    isArchived: false,
    isBlocked: false,
    hasRestrictedBlockers: false,
    childDoneCount: 0,
    childTotalCount: 0,
    version: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function apiRuntime(
  handler: (url: URL, init?: RequestInit) => Response | Promise<Response>,
  migrated = ['tasks', 'home'],
) {
  const calls: { url: URL; method: string }[] = [];
  const fetch = async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://api.test');
    calls.push({ url, method: init?.method ?? 'GET' });
    return handler(url, init);
  };
  const runtime = createAppRuntime(API_ONLY, null, { fetch, migrated });
  runtime.setCapabilities(migrated);
  return { runtime, calls };
}

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});

afterEach(async () => {
  cleanup();
  window.localStorage.clear();
  resetAllStores();
  await tick(10);
});

/** The Projects widget is opt-in, so place it in the saved layout before Home reads it. */
function showProjects() {
  const layout = JSON.stringify([{ id: 'due', size: 's' }, { id: 'projects', size: 'm' }]);
  window.localStorage.setItem(`achilles.home.layout.v1.${ALEX_ID}`, layout);
}

describe('Home demo work scope', () => {
  it('uses ACL, project and product focus, excludes archived and epics, and opens the real item', async () => {
    let shell: ReturnType<typeof useAchilles> | null = null;
    let teams: ReturnType<typeof useWorkTeams> | null = null;
    function Probe() {
      shell = useAchilles();
      teams = useWorkTeams();
      return null;
    }
    baseProviders(
      <>
        <Probe />
        <HomeModule />
      </>,
      demoDataSource(),
    );

    const due = await screen.findByRole('region', { name: 'My tasks' });
    expect(await within(due).findByText('Visible today task')).toBeTruthy();
    expect(within(due).getByText('Other project task')).toBeTruthy();
    expectAbsent(screen.queryByText('Hidden private task'));
    expectAbsent(screen.queryByText('Archived project task'));
    expectAbsent(screen.queryByText('Epic task'));
    expectAbsent(screen.queryByText('Jordan task'));
    expect(screen.getByText('1 task due today')).toBeTruthy();

    const user = userEvent.setup();
    await user.click(within(due).getByRole('button', { name: 'Visible today task' }));
    expect(shell!.activeModule).toBe('tasks');
    expect(shell!.selectedTaskId).toBe('visible-today');

    let productKey: string | null = null;
    act(() => {
      productKey = teams!.createProduct('Focused product', [Q4_LAUNCH_ID]);
    });
    await tick();
    act(() => {
      teams!.setFocus(productKey as never);
    });
    await waitFor(() => {
      expectAbsent(screen.queryByText('Other project task'));
    });
    expect(await within(due).findByText('Visible today task')).toBeTruthy();
    expectAbsent(screen.queryByText('Hidden private task'));

    act(() => {
      teams!.setFocus(`project:${WEBSITE_ID}`);
    });
    await waitFor(() => expectAbsent(within(due).queryByText('Visible today task')));
    expect(await within(due).findByText('Other project task')).toBeTruthy();

    act(() => {
      teams!.setFocus(null);
    });
    expect(await within(due).findByText('Visible today task')).toBeTruthy();
    expect(within(due).getByText('Other project task')).toBeTruthy();
  });

  it('counts finished work in demo project progress', async () => {
    let shell: ReturnType<typeof useAchilles> | null = null;
    function Probe() {
      shell = useAchilles();
      return null;
    }
    showProjects();
    baseProviders(<><Probe /><HomeModule /></>, demoDataSource());
    await screen.findByRole('region', { name: 'My tasks' });
    const name = shell!.projects.find((project) => project.id === Q4_LAUNCH_ID)!.name;
    const before = Number((await screen.findByRole('progressbar', { name: `${name} progress` })).getAttribute('aria-valuenow'));
    act(() => { shell!.updateTask('visible-today', { status: 'done' }); });
    await waitFor(() => expect(screen.getByRole('progressbar', { name: `${name} progress` }).getAttribute('aria-valuenow')).toBe(String(before + 1)));
  });

  it('switches the visible work to the next demo user', async () => {
    function SwitchUser() {
      const ctx = useAchilles();
      return (
        <button type="button" onClick={() => ctx.switchCurrentUser(JORDAN_ID)}>
          Switch to Jordan
        </button>
      );
    }
    baseProviders(
      <>
        <SwitchUser />
        <HomeModule />
      </>,
      demoDataSource(),
    );
    const due = await screen.findByRole('region', { name: 'My tasks' });
    expect(await within(due).findByText('Visible today task')).toBeTruthy();
    expectAbsent(screen.queryByText('Jordan task'));

    await userEvent.setup().click(screen.getByRole('button', { name: 'Switch to Jordan' }));
    await waitFor(() => expectAbsent(screen.queryByText('Visible today task')));
    expect(await screen.findByText('Jordan task')).toBeTruthy();
  });
});

describe('Home API work', () => {
  it('loads authoritative API work only, scopes by actor, and shows focus and pagination', async () => {
    let shell: ReturnType<typeof useAchilles> | null = null;
    function Probe() {
      shell = useAchilles();
      return null;
    }
    const calls: URL[] = [];
    const { runtime } = apiRuntime((url) => {
      calls.push(url);
      if (url.pathname === '/v1/work-items') {
        const focusKind = url.searchParams.get('focusKind');
        const cursor = url.searchParams.get('cursor');
        if (focusKind === 'product') {
          return Response.json({ data: [summaryResponse({ id: 'focused', title: 'Focused API task' })], nextCursor: null });
        }
        if (cursor === 'next-1') {
          return Response.json({ data: [summaryResponse({ id: 'api-task-b', title: 'API task B' })], nextCursor: null });
        }
        return Response.json({
          data: [summaryResponse()],
          nextCursor: 'next-1',
        });
      }
      return envelope(404, 'not_found');
    });

    function FocusControls() {
      const nav = useServerNavigation();
      return (
        <>
          <button type="button" onClick={() => nav.setFocus('product:33333333-3333-5333-8333-333333333333')}>
            Focus product
          </button>
          <button type="button" onClick={() => nav.setFocus(null)}>
            Clear focus
          </button>
        </>
      );
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    apiProviders(
      runtime,
      ['tasks', 'home'],
      seedWorkspaceDataSource,
      <>
        <Probe />
        <FocusControls />
        <HomeModule />
      </>,
      queryClient,
    );

    const due = await screen.findByRole('region', { name: 'My tasks' });
    expect(await within(due).findByText('API task A')).toBeTruthy();
    expectAbsent(screen.queryByRole('checkbox', { name: 'Complete API task A' }));
    expectAbsent(screen.queryByText('Visible today task'));
    expectAbsent(screen.queryByText('Approve 27" monitor purchase request (APR-2026-041)'));
    expect(queryClient.getQueryCache().getAll().some((query) => {
      const key = query.queryKey;
      return key[0] === 'work' && key[1] === 0 && key[2] === ORG_ID && key[3] === ALEX_ID;
    })).toBe(true);

    const first = calls.find((url) => url.pathname === '/v1/work-items');
    expect(first?.searchParams.get('assigneeId')).toBe(ALEX_ID);
    expect(first?.searchParams.getAll('category')).toEqual(['backlog', 'todo', 'in_progress', 'in_review']);
    expect(first?.searchParams.get('archive')).toBe('exclude');
    expect(first?.searchParams.get('sort')).toBe('dueOn');
    expect(first?.searchParams.get('limit')).toBe('50');

    const user = userEvent.setup();
    await user.click(within(due).getByRole('button', { name: 'Load more' }));
    expect(await within(due).findByText('API task B')).toBeTruthy();
    expect(calls.some((url) => url.searchParams.get('cursor') === 'next-1')).toBe(true);

    await user.click(screen.getByRole('button', { name: 'Focus product' }));
    await waitFor(() => expectAbsent(within(due).queryByText('API task A')));
    expect(await within(due).findByText('Focused API task')).toBeTruthy();
    const focusedCall = calls.find((url) => url.searchParams.get('focusKind') === 'product');
    expect(focusedCall?.searchParams.get('focusId')).toBe('33333333-3333-5333-8333-333333333333');

    await user.click(screen.getByRole('button', { name: 'Clear focus' }));
    expect(await within(due).findByText('API task A')).toBeTruthy();

    await user.click(within(due).getByRole('button', { name: 'API task A' }));
    expect(shell!.activeModule).toBe('tasks');
    expect(window.location.search).toBe('?item=api-task-a');
  });

  it('shows loading then a denial without seed data, and retries a failed request', async () => {
    let release: (() => void) | null = null;
    let mode: 'slow' | 'error' | 'ok' = 'slow';
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { runtime } = apiRuntime(async (url) => {
      if (url.pathname !== '/v1/work-items') return envelope(404, 'not_found');
      await gate;
      if (mode === 'error') return envelope(500, 'internal', { message: 'Boom.' });
      if (mode === 'ok') {
        return Response.json({ data: [summaryResponse({ id: 'retry-task', title: 'Recovered API task' })], nextCursor: null });
      }
      return Response.json({ data: [summaryResponse({ id: 'slow-task', title: 'Slow API task' })], nextCursor: null });
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    apiProviders(
      runtime,
      ['tasks', 'home'],
      seedWorkspaceDataSource,
      <HomeModule />,
      queryClient,
    );

    expect(await screen.findByRole('status', { name: 'Loading work' })).toBeTruthy();
    expectAbsent(screen.queryByText('Visible today task'));
    mode = 'error';
    act(() => release?.());
    expect(await screen.findByText('Work couldn’t be loaded.')).toBeTruthy();
    expectAbsent(screen.queryByText('Slow API task'));
    expectAbsent(screen.queryByText('Visible today task'));

    mode = 'ok';
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Recovered API task')).toBeTruthy();
  });

  it('compares API due dates with the real day, not the demo day', async () => {
    const day = (offset: number) => {
      const now = new Date();
      return todayIsoLocal(new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset));
    };
    const { runtime } = apiRuntime((url) =>
      url.pathname === '/v1/work-items'
        ? Response.json({
            data: [
              summaryResponse({ id: 'late', title: 'Late API task', dueOn: day(-1) }),
              summaryResponse({ id: 'now', title: 'Due now API task', dueOn: day(0) }),
            ],
            nextCursor: null,
          })
        : envelope(404, 'not_found'),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    apiProviders(runtime, ['tasks', 'home'], seedWorkspaceDataSource, <HomeModule />, queryClient);

    expect(await screen.findByText('1 task due today')).toBeTruthy();
    const due = screen.getByRole('region', { name: 'My tasks' });
    expect(within(due).getByText('Overdue · Yesterday')).toBeTruthy();
    expect(within(due).getByText('Today')).toBeTruthy();
  });

  it('shows a denied state for refused API work and hides cached rows', async () => {
    const { runtime } = apiRuntime((url) =>
      url.pathname === '/v1/work-items'
        ? envelope(403, 'permission_denied', { message: 'No access.' })
        : envelope(404, 'not_found'),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    apiProviders(
      runtime,
      ['tasks', 'home'],
      seedWorkspaceDataSource,
      <HomeModule />,
      queryClient,
    );
    expect(await screen.findByText('Work isn’t available to you.')).toBeTruthy();
    expectAbsent(screen.queryByText('Visible today task'));
    expectAbsent(screen.queryByRole('button', { name: 'Retry' }));
  });

  it('starts a fresh scoped query after the session epoch changes', async () => {
    let releaseSecond: (() => void) | null = null;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let count = 0;
    const { runtime } = apiRuntime(async (url) => {
      if (url.pathname !== '/v1/work-items') return envelope(404, 'not_found');
      count += 1;
      if (count === 1) {
        return Response.json({ data: [summaryResponse({ title: 'First scope task' })], nextCursor: null });
      }
      await secondGate;
      return Response.json({ data: [summaryResponse({ id: 'second-scope', title: 'Second scope task' })], nextCursor: null });
    });
    function ScopeBump() {
      const { setActingUser } = useRuntimeActions();
      return (
        <button type="button" onClick={() => setActingUser('another-actor')}>
          Bump scope
        </button>
      );
    }
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    apiProviders(
      runtime,
      ['tasks', 'home'],
      seedWorkspaceDataSource,
      <>
        <ScopeBump />
        <HomeModule />
      </>,
      queryClient,
    );
    expect(await screen.findByText('First scope task')).toBeTruthy();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Bump scope' }));
    expect(await screen.findByRole('status', { name: 'Loading work' })).toBeTruthy();
    expectAbsent(screen.queryByText('First scope task'));
    act(() => releaseSecond?.());
    expect(await screen.findByText('Second scope task')).toBeTruthy();
    expect(queryClient.getQueryCache().getAll().some((query) => {
      const key = query.queryKey;
      return key[0] === 'work' && key[1] === 1 && key[2] === ORG_ID && key[3] === ALEX_ID;
    })).toBe(true);
  });

  it('lists API projects without invented totals and names the focused product', async () => {
    showProjects();
    const id = '33333333-3333-5333-8333-333333333333';
    const { runtime } = apiRuntime((url) => {
      if (url.pathname === '/v1/work-items') return Response.json({ data: [], nextCursor: null });
      if (url.pathname === '/v1/projects') return Response.json({ data: [
        { id: 'p1', key: 'LCH', name: 'Real launch', color: '#345', state: 'active' },
        { id: 'p2', key: 'OLD', name: 'Old launch', color: '#345', state: 'archived' },
      ], nextCursor: null });
      if (url.pathname === `/v1/products/${id}`) return Response.json({ id, name: 'Payments' });
      return envelope(404, 'not_found');
    });
    function Focus() {
      const nav = useServerNavigation();
      return <button type="button" onClick={() => nav.setFocus(`product:${id}`)}>Focus product</button>;
    }
    apiProviders(runtime, ['tasks', 'home'], seedWorkspaceDataSource, <><Focus /><HomeModule /></>,
      new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    expect(await screen.findByText('Real launch')).toBeTruthy();
    expectAbsent(screen.queryByText('Old launch'));
    expectAbsent(screen.queryByRole('progressbar', { name: 'Real launch progress' }));
    fireEvent.click(screen.getByRole('button', { name: 'Focus product' }));
    expect((await screen.findAllByText('No open tasks in Payments.')).length).toBeGreaterThan(0);
  });

  it('keeps loaded rows on Load more failure and retries with Try again', async () => {
    let failSecond = true;
    const { runtime } = apiRuntime((url) => {
      if (url.pathname !== '/v1/work-items') return envelope(404, 'not_found');
      if (url.searchParams.get('cursor') === 'page-2') {
        if (failSecond) return envelope(500, 'internal', { message: 'Temporary error.' });
        return Response.json({
          data: [summaryResponse({ id: 'api-task-2', title: 'Loaded second task' })],
          nextCursor: null,
        });
      }
      return Response.json({
        data: [summaryResponse({ id: 'api-task-1', title: 'Loaded first task' })],
        nextCursor: 'page-2',
      });
    });
    apiProviders(
      runtime,
      ['tasks', 'home'],
      seedWorkspaceDataSource,
      <HomeModule />,
      new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    );
    const due = await screen.findByRole('region', { name: 'My tasks' });
    expect(await within(due).findByText('Loaded first task')).toBeTruthy();

    const user = userEvent.setup();
    await user.click(within(due).getByRole('button', { name: 'Load more' }));
    const retry = await within(due).findByRole('button', { name: 'Try again' });
    expect(within(due).getByText('Loaded first task')).toBeTruthy();
    expect(within(due).getByRole('alert')).toBeTruthy();

    failSecond = false;
    await user.click(retry);
    expect(await within(due).findByText('Loaded second task')).toBeTruthy();
    expect(within(due).getByText('Loaded first task')).toBeTruthy();
    expectAbsent(within(due).queryByRole('button', { name: 'Try again' }));
  });
});
