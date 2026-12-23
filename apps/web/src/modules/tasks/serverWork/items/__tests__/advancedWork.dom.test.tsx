import { expectAbsent } from '../../../../../test/expectAbsent';
import { afterEach, describe, expect, it } from 'bun:test';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { resetAllStores } from '../../../../../store/resetRegistry';
import { renderServerItems } from './harness';
import {
  createMockServer,
  DONE_ID,
  EPIC_ID,
  OWNER_ID,
  PROJECT_1,
  STANDALONE_ID,
  T0,
  TASK_ID,
} from './mockServer';

afterEach(() => {
  resetAllStores();
});

function calls(server: ReturnType<typeof createMockServer>, method: string, pathname: string) {
  return server.requests.filter((req) => req.method === method && req.pathname === pathname);
}

function seedView(server: ReturnType<typeof createMockServer>, overrides: Record<string, unknown> = {}) {
  server.state.views.set('view-1', {
    id: 'view-1',
    ownerId: OWNER_ID,
    name: 'High priority',
    filters: {
      explorer: {
        where: {
          kind: 'all',
          children: [{ kind: 'rule', field: 'priority', op: '=', values: ['high'] }],
        },
        order: [],
        groups: [],
      },
    } as never,
    sort: 'dueOn',
    layout: 'list',
    groupBy: 'none',
    columns: [],
    schemaVersion: 1,
    version: 1,
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  } as never);
}

describe('API-mode Work advanced explorer, timeline, saved views and bulk edit', () => {
  it('loads every page before applying an advanced saved query and never shows partial totals', async () => {
    const server = createMockServer({ pageSize: 2 });
    server.state.details.get(TASK_ID)!.priority = 'high';
    server.state.details.get(DONE_ID)!.priority = 'high';
    server.state.details.get(STANDALONE_ID)!.priority = 'high';
    server.state.details.get(EPIC_ID)!.priority = 'low';
    seedView(server);
    const user = userEvent.setup();
    renderServerItems(server);

    await screen.findByText('Review onboarding copy');
    expect(screen.getByText('4 items')).toBeTruthy();
    expectAbsent(screen.queryByText('2 items'));

    const select = (await screen.findByLabelText('Saved views')) as HTMLSelectElement;
    await waitFor(() => expect([...select.options].some((option) => option.value === 'view-1')).toBe(true));
    await user.selectOptions(select, 'view-1');

    await waitFor(() => expect(screen.getByText('3 items')).toBeTruthy());
    // The epic did not match; it stays only to show where its child sits, so it cannot be picked.
    expect(screen.getByRole('checkbox', { name: 'Select WRK-2' })).toBeTruthy();
    expectAbsent(screen.queryByRole('checkbox', { name: 'Select WRK-1' }));
    expect(screen.getByText('Review onboarding copy')).toBeTruthy();
    expect(screen.getByText('Ship brief')).toBeTruthy();
    expect(screen.getByText('Personal follow-up')).toBeTruthy();
    const list = calls(server, 'GET', '/v1/work-items');
    expect(list.length).toBeGreaterThanOrEqual(2);
    expect(list.map((request) => request.search.get('cursor'))).toEqual([null, '2']);
    expect(calls(server, 'GET', '/v1/work-views/view-1')).toHaveLength(1);
  });

  it('fails closed when a follow-up page errors and recovers after retry', async () => {
    const server = createMockServer({ pageSize: 2 });
    let fail = true;
    server.setIntercept((req) =>
      fail && req.method === 'GET' && req.pathname === '/v1/work-items' && req.search.get('cursor') === '2'
        ? server.apiError(500, 'internal', 'Something went wrong on our side.')
        : null,
    );
    renderServerItems(server);
    await screen.findByText('Review onboarding copy');

    fireEvent.click(screen.getByRole('button', { name: 'Timeline' }));
    expect(await screen.findByText('Could not load all matching work')).toBeTruthy();
    expectAbsent(screen.queryByText('2 items'));
    expectAbsent(screen.queryByRole('table', { name: 'Timeline table' }));
    expect(screen.getByText('Counting…')).toBeTruthy();

    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByText('4 items')).toBeTruthy());
    expect(screen.getByRole('table', { name: 'Timeline table' })).toBeTruthy();
  });

  it('guards repeated cursors instead of looping or showing partial results', async () => {
    const server = createMockServer({ pageSize: 2 });
    const page = [{
      id: TASK_ID,
      key: 'WRK-2',
      title: 'Review onboarding copy',
      typeKey: 'task',
      category: 'todo',
      priority: 'high',
      projectId: PROJECT_1,
      teamId: null,
      parentId: null,
      assigneeId: OWNER_ID,
      reporterId: OWNER_ID,
      startOn: null,
      dueOn: '2026-12-20',
      publishOn: null,
      publishedAt: null,
      labels: [],
      isArchived: false,
      isBlocked: false,
      hasRestrictedBlockers: false,
      childDoneCount: 0,
      childTotalCount: 0,
      version: 1,
      createdAt: T0,
      updatedAt: T0,
      facets: { products: [], features: [], sprints: [], sources: [], description: '', fields: {} },
    }];
    server.setIntercept((req) => {
      if (req.method !== 'GET' || req.pathname !== '/v1/work-items') return null;
      return server.json({ data: page, nextCursor: 'stuck' });
    });
    renderServerItems(server);
    expect(await screen.findByText('Could not load all matching work')).toBeTruthy();
    expect(screen.getByText(/A work page repeated/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Timeline' }));
    expect(screen.getByText('Could not load all matching work')).toBeTruthy();
    expect(calls(server, 'GET', '/v1/work-items')).toHaveLength(2);
    expectAbsent(screen.queryByText('1 item'));
  });

  it('renders accessible inclusive Timeline ranges, target line and Unscheduled work', async () => {
    const server = createMockServer();
    server.state.details.get(TASK_ID)!.startOn = '2026-12-18';
    server.state.projects[0]!.targetOn = '2026-12-21';
    renderServerItems(server);
    await screen.findByText('Review onboarding copy');
    fireEvent.click(screen.getByRole('button', { name: 'Timeline' }));
    const table = await screen.findByRole('table', { name: 'Timeline table' });
    expect(within(table).getByText('WRK-2')).toBeTruthy();
    expect(within(table).getByText('2026-12-18')).toBeTruthy();
    expect(within(table).getByText('2026-12-20')).toBeTruthy();
    const row = within(table).getByText('WRK-2').closest('tr')!;
    expect(within(row).getByText('Ready')).toBeTruthy();
    const unscheduled = screen.getByRole('region', { name: 'Unscheduled' });
    expect(within(unscheduled).getByText('Personal follow-up')).toBeTruthy();
    expect(screen.getByTitle(/Dec 18.* to Dec 20/)).toBeTruthy();
    expect(screen.getByText('Target')).toBeTruthy();
    const standaloneRow = within(table).getByText('WRK-4').closest('tr')!;
    expect(within(standaloneRow).getAllByText('Unscheduled')).toHaveLength(2);
  });

  it('saves, loads, updates and deletes a private named saved view with server versions', async () => {
    const server = createMockServer();
    const user = userEvent.setup();
    renderServerItems(server);
    await screen.findByText('Review onboarding copy');
    await waitFor(() => expect(calls(server, 'GET', '/v1/work-views')).toHaveLength(1));

    fireEvent.change(screen.getByLabelText('Search work list'), { target: { value: 'onboarding' } });
    fireEvent.click(screen.getByRole('button', { name: 'Display options' }));
    const display = await screen.findByRole('dialog', { name: 'Display options' });
    fireEvent.change(within(display).getByLabelText('Group by'), { target: { value: 'Team' } });
    fireEvent.change(within(display).getByLabelText('Sort by'), { target: { value: 'Priority' } });
    fireEvent.click(within(display).getByRole('button', { name: 'Done' }));

    await user.click(screen.getByRole('button', { name: 'Save view' }));
    const saveDialog = await screen.findByRole('dialog', { name: 'Save view' });
    fireEvent.change(within(saveDialog).getByLabelText('View name'), { target: { value: 'My query' } });
    fireEvent.click(within(saveDialog).getByRole('button', { name: 'Save view' }));
    await waitFor(() => expect(calls(server, 'POST', '/v1/work-views')).toHaveLength(1));
    const created = calls(server, 'POST', '/v1/work-views')[0]!;
    expect(created.body).toMatchObject({
      name: 'My query',
      sort: '-priority',
      layout: 'list',
      groupBy: 'team',
      columns: ['priority'],
    });
    const filters = (created.body as { filters: Record<string, unknown> }).filters;
    expect(filters.q).toBe('onboarding');
    expect(filters.explorer).toEqual({
      where: { kind: 'all', children: [] },
      order: [],
      groups: [{ field: 'team', direction: 'asc', bucket: 'value' }],
    });
    expect(filters).not.toHaveProperty('focusKind');
    expect(filters).not.toHaveProperty('focusId');
    expect(JSON.stringify(created.body)).not.toContain('ownerId');

    const viewId = [...server.state.views.keys()][0]!;
    await waitFor(() => expect(screen.getByRole('button', { name: 'Update view' })).toBeTruthy());
    fireEvent.change(screen.getByLabelText('Search work list'), { target: { value: 'brief' } });

    server.setIntercept((req) =>
      req.method === 'PATCH' && req.pathname === `/v1/work-views/${viewId}`
        ? server.apiError(409, 'conflict', 'The request conflicts with the current state.')
        : null,
    );
    await user.click(screen.getByRole('button', { name: 'Update view' }));
    expect(await screen.findByText(/Latest saved view loaded/)).toBeTruthy();
    expect(screen.getByLabelText('Search work list')).toHaveProperty('value', 'brief');
    expect(calls(server, 'GET', `/v1/work-views/${viewId}`).length).toBeGreaterThanOrEqual(1);

    server.setIntercept(null);
    await user.click(screen.getByRole('button', { name: 'Update view' }));
    await waitFor(() => expect(calls(server, 'PATCH', `/v1/work-views/${viewId}`)).toHaveLength(2));
    const patches = calls(server, 'PATCH', `/v1/work-views/${viewId}`);
    expect(patches[0]!.body).toMatchObject({ expectedVersion: 1 });
    expect(patches[1]!.body).toMatchObject({
      expectedVersion: 1,
      sort: '-priority',
      layout: 'list',
      groupBy: 'team',
    });
    expect((patches[1]!.body as { filters: Record<string, unknown> }).filters.q).toBe('brief');

    const deleteButton = await screen.findByRole('button', { name: 'Delete saved view My query' });
    await user.click(deleteButton);
    await waitFor(() => expect(calls(server, 'DELETE', `/v1/work-views/${viewId}`)).toHaveLength(1));
    expect(calls(server, 'DELETE', `/v1/work-views/${viewId}`)[0]!.search.get('expectedVersion')).toBe('2');
    expect(server.state.details.size).toBeGreaterThan(0);
    await waitFor(() => expectAbsent(screen.queryByRole('button', { name: 'Delete saved view My query' })));
  });

  it('submits one atomic bulk edit, preserves drafts on conflict, refreshes and retries with latest versions', async () => {
    const server = createMockServer();
    const user = userEvent.setup();
    renderServerItems(server);
    await screen.findByText('Review onboarding copy');

    await user.click(screen.getByRole('checkbox', { name: 'Select WRK-2' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select WRK-3' }));
    await user.click(screen.getByRole('button', { name: 'Bulk edit' }));
    let dialog = await screen.findByRole('dialog', { name: 'Bulk edit' });
    expect(within(dialog).getByText('2 selected')).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('Priority'), { target: { value: 'urgent' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply changes' }));
    await waitFor(() => expect(calls(server, 'POST', '/v1/work-items/bulk-edit')).toHaveLength(1));
    const first = calls(server, 'POST', '/v1/work-items/bulk-edit')[0]!;
    expect(first.headers['idempotency-key']).toBeTruthy();
    expect(first.body).toMatchObject({ changes: { priority: 'urgent' } });
    const targets = (first.body as { targets: { id: string; expectedVersion: number }[] }).targets;
    expect(targets).toHaveLength(2);
    expect(new Set(targets.map((target) => target.id))).toEqual(new Set([TASK_ID, DONE_ID]));
    expect(targets.every((target) => target.expectedVersion === 1)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expectAbsent(screen.queryByRole('dialog', { name: 'Bulk edit' }));
    expect(server.state.details.get(TASK_ID)?.priority).toBe('urgent');

    await user.click(screen.getByRole('checkbox', { name: 'Select WRK-2' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select WRK-3' }));
    await user.click(screen.getByRole('button', { name: 'Bulk edit' }));
    dialog = await screen.findByRole('dialog', { name: 'Bulk edit' });
    fireEvent.change(within(dialog).getByLabelText('Priority'), { target: { value: 'high' } });
    server.setIntercept((req) => {
      if (req.method !== 'POST' || req.pathname !== '/v1/work-items/bulk-edit') return null;
      const row = server.state.details.get(TASK_ID)!;
      row.version += 1;
      return server.apiError(409, 'conflict', 'The request conflicts with the current state.');
    });
    const beforeRefresh = calls(server, 'GET', '/v1/work-items').length;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply changes' }));
    expect(await within(dialog).findByRole('alert')).toBeTruthy();
    expect(within(dialog).getByRole('alert').textContent).toContain('selection and changes were kept');
    expect((within(dialog).getByLabelText('Priority') as HTMLSelectElement).value).toBe('high');
    expect(within(dialog).getByText('2 selected')).toBeTruthy();
    await waitFor(() => expect(calls(server, 'GET', '/v1/work-items').length).toBeGreaterThan(beforeRefresh));

    server.setIntercept(null);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply changes' }));
    await waitFor(() => expect(calls(server, 'POST', '/v1/work-items/bulk-edit')).toHaveLength(3));
    const retry = calls(server, 'POST', '/v1/work-items/bulk-edit')[2]!;
    const retryTargets = (retry.body as { targets: { id: string; expectedVersion: number }[] }).targets;
    expect(retryTargets.find((target) => target.id === TASK_ID)?.expectedVersion).toBe(3);
    expect(retryTargets.find((target) => target.id === DONE_ID)?.expectedVersion).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expectAbsent(screen.queryByRole('dialog', { name: 'Bulk edit' }));
    expect(server.state.details.get(DONE_ID)?.priority).toBe('high');
  });

  it('hides saved view writes and bulk edit from guests', async () => {
    const server = createMockServer({ role: 'guest' });
    renderServerItems(server);
    await screen.findByText('Review onboarding copy');
    expectAbsent(screen.queryByRole('button', { name: 'Save view' }));
    expectAbsent(screen.queryByRole('button', { name: 'Bulk edit' }));
    expectAbsent(screen.queryByRole('checkbox', { name: 'Select WRK-2' }));
  });


  it('draws grouped Timeline bars on one shared time scale', async () => {
    const server = createMockServer();
    const early = server.state.details.get(TASK_ID)!;
    const late = server.state.details.get(DONE_ID)!;
    Object.assign(early, { startOn: '2026-12-01', dueOn: '2026-12-02', priority: 'high' });
    Object.assign(late, { startOn: '2026-12-09', dueOn: '2026-12-10', priority: 'low' });
    server.state.details.delete(EPIC_ID);
    const criteria = { where: { kind: 'all', children: [] }, order: [], groups: [{ field: 'priority', direction: 'desc', bucket: 'value' }] };
    seedView(server, { filters: { explorer: criteria } as never, layout: 'timeline' });
    renderServerItems(server);
    const select = (await screen.findByLabelText('Saved views')) as HTMLSelectElement;
    await waitFor(() => expect([...select.options].some((option) => option.value === 'view-1')).toBe(true));
    fireEvent.change(select, { target: { value: 'view-1' } });
    const first = await screen.findByTitle(/Dec 1\b.* to Dec 2\b/);
    const last = await screen.findByTitle(/Dec 9\b.* to Dec 10\b/);
    // Ten days in all: two of them cover a fifth, and the later item starts after eight.
    expect([first.style.left, first.style.width]).toEqual(['0%', '20%']);
    expect([last.style.left, last.style.width]).toEqual(['80%', '20%']);
  });
});

const PROJECT_2 = PROJECT_1;
void PROJECT_2;
