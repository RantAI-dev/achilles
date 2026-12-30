import { expectAbsent } from '../../../../../test/expectAbsent';
import { afterEach, describe, expect, it } from 'bun:test';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { resetAllStores } from '../../../../../store/resetRegistry';
import { renderServerItems } from './harness';
import {
  createMockServer,
  detailOf,
  OWNER_ID,
  PRODUCT_1,
  PROJECT_1,
  TASK_ID,
  TEAM_1,
} from './mockServer';

afterEach(() => {
  resetAllStores();
});

function calls(server: ReturnType<typeof createMockServer>, method: string, prefix: string) {
  return server.requests.filter(
    (req) =>
      req.method === method &&
      (prefix.endsWith('/') ? req.pathname.startsWith(prefix) : req.pathname === prefix),
  );
}

describe('API-mode Work registry', () => {
  it('keeps roster open work scoped to the selected project and team', async () => {
    const server = createMockServer();
    renderServerItems(server, { props: { projectId: PROJECT_1, teamId: TEAM_1, openOnly: true } });
    await waitFor(() => expect(calls(server, 'GET', '/v1/work-items').length).toBeGreaterThan(0));
    const query = calls(server, 'GET', '/v1/work-items')[0]!.search;
    expect(query.get('projectId')).toBe(PROJECT_1);
    expect(query.get('teamId')).toBe(TEAM_1);
    expect(query.getAll('category')).toEqual(['backlog', 'todo', 'in_progress', 'in_review']);
  });

  it('names the embedded list Work and leaves out the column its context already fixes', async () => {
    renderServerItems(createMockServer(), { props: { projectId: PROJECT_1 } });
    expect(await screen.findByRole('heading', { name: 'Work', level: 2 })).toBeTruthy();
    const table = await screen.findByRole('treegrid');
    expect(within(table).getByRole('columnheader', { name: 'Team' })).toBeTruthy();
    expectAbsent(within(table).queryByRole('columnheader', { name: 'Project' }));
  });

  it('explains an empty personal bucket without offering to create work', async () => {
    const server = createMockServer();
    server.state.details.clear();
    renderServerItems(server, { props: { mine: true, personalBucket: 'overdue' } });
    expect(await screen.findByText('Nothing overdue.')).toBeTruthy();
    expectAbsent(screen.queryByText('No work here yet.'));
  });

  it('loads every page of a project so its tree is whole', async () => {
    const server = createMockServer({ pageSize: 2 });
    renderServerItems(server, { props: { projectId: PROJECT_1 } });
    expect(await screen.findByText('Launch campaign')).toBeTruthy();
    expect(calls(server, 'GET', '/v1/work-items').at(-1)!.search.get('cursor')).toBe('2');
    expectAbsent(screen.queryByRole('button', { name: 'Load more work' }));
    const epic = screen.getByText('Launch campaign').closest('[role="row"]')!;
    const child = screen.getByText('Ship brief').closest('[role="row"]')!;
    expect(epic.getAttribute('aria-level')).toBe('1');
    expect(child.getAttribute('aria-level')).toBe('2');
  });

  it('shows work across projects as a tree that names each project', async () => {
    renderServerItems(createMockServer({ pageSize: 2 }));
    const epic = (await screen.findByText('Launch campaign')).closest<HTMLElement>('[role="row"]')!;
    const child = screen.getByText('Ship brief').closest<HTMLElement>('[role="row"]')!;
    expect([epic, child].map((row) => row.getAttribute('aria-level'))).toEqual(['1', '2']);
    expect(screen.getByRole('columnheader', { name: 'Project' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse all' }));
    expectAbsent(screen.queryByText('Ship brief'));
  });

  it('fills the tree across projects up to a limit and offers the rest', async () => {
    const server = createMockServer();
    server.setIntercept((req) => {
      if (req.method !== 'GET' || req.pathname !== '/v1/work-items') return null;
      const start = Number(req.search.get('cursor') ?? 0);
      const data = Array.from({ length: 250 }, (_, i) => detailOf(`row-${start + i}`, `OPS-${start + i}`, { title: `Row ${start + i}` }));
      return Response.json({ data, nextCursor: String(start + 250) });
    });
    renderServerItems(server);
    expect(await screen.findByText('500 items', undefined, { timeout: 8000 })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Load more work' })).toBeTruthy();
    expect(calls(server, 'GET', '/v1/work-items')).toHaveLength(2);
  }, 15000);

  it('lists with context params, pages by cursor, searches, filters and sorts on the server', async () => {
    const server = createMockServer({ pageSize: 2 });
    const user = userEvent.setup();
    renderServerItems(server, {
      props: { productId: PRODUCT_1, teamId: TEAM_1 },
    });

    expect(await screen.findByText('Review onboarding copy')).toBeTruthy();
    expect(screen.getByText('Ship brief')).toBeTruthy();
    expect(screen.getByText('3 items')).toBeTruthy();

    const first = calls(server, 'GET', '/v1/work-items')[0]!;
    expect(first.search.get('productId')).toBe(PRODUCT_1);
    expect(first.search.get('teamId')).toBe(TEAM_1);
    expect(first.search.get('assigneeId')).toBeNull();
    expect(first.search.get('sort')).toBe('dueOn');
    expect(first.search.get('archive')).toBeNull();

    expect(screen.getByText('Launch campaign')).toBeTruthy();
    const second = calls(server, 'GET', '/v1/work-items')[1]!;
    expect(second.search.get('cursor')).toBe('2');

    const search = screen.getByLabelText('Search work list');
    fireEvent.change(search, { target: { value: 'onboarding' } });
    await waitFor(() => expectAbsent(screen.queryByText('Launch campaign')));
    expect(screen.getByText('Review onboarding copy')).toBeTruthy();
    expect(screen.getByText('1 item')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /^Filter/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Filter work' });
    fireEvent.change(within(dialog).getByLabelText('Priority'), { target: { value: 'high' } });
    fireEvent.change(within(dialog).getByLabelText('Label'), { target: { value: 'launch' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply filters' }));
    await waitFor(() => {
      const latest = calls(server, 'GET', '/v1/work-items').at(-1)!;
      expect(latest.search.get('q')).toBe('onboarding');
      expect(latest.search.get('priority')).toBe('high');
      expect(latest.search.get('label')).toBe('launch');
    });
    expect(screen.getByRole('button', { name: 'Remove filter Priority: High' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Display options' }));
    const display = await screen.findByRole('dialog', { name: 'Display options' });
    fireEvent.change(within(display).getByLabelText('Sort by'), { target: { value: 'Priority' } });
    fireEvent.click(within(display).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      const latest = calls(server, 'GET', '/v1/work-items').at(-1)!;
      expect(latest.search.get('sort')).toBe('-priority');
    });
  });

  it('names work without an assignee as unassigned, in the list and on the board', async () => {
    const server = createMockServer();
    server.setIntercept((req) =>
      req.method === 'GET' && req.pathname === '/v1/work-items'
        ? Response.json({
            data: [detailOf('free', 'OPS-1', { title: 'Free work', assigneeId: null })],
            nextCursor: null,
          })
        : null,
    );
    renderServerItems(server);
    expect(await screen.findByText('Free work')).toBeTruthy();
    expect(screen.getByText('Unassigned')).toBeTruthy();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Board' }));
    expect(await screen.findByRole('button', { name: 'OPS-1 Free work' })).toBeTruthy();
    expect(screen.getByText('Unassigned')).toBeTruthy();
    expectAbsent(screen.queryByText('Unknown user'));
  });

  it('scopes My Work to the active user with the same actor-aware request', async () => {
    const server = createMockServer();
    renderServerItems(server, { props: { mine: true } });
    expect(await screen.findByText('Ship brief')).toBeTruthy();
    expect(calls(server, 'GET', '/v1/work-items')[0]!.search.get('assigneeId')).toBe(OWNER_ID);
    expectAbsent(screen.queryByText('Review onboarding copy'));
  });

  it('shows loading, refused, retryable and empty list states safely', async () => {
    const refused = createMockServer();
    refused.setIntercept((req) =>
      req.method === 'GET' && req.pathname === '/v1/work-items'
        ? refused.apiError(403, 'permission_denied', 'Permission denied.')
        : null,
    );
    const first = renderServerItems(refused);
    expect(await screen.findByText('Work list unavailable')).toBeTruthy();
    expect(screen.getByText('Permission denied.')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Retry' }));
    expect(refused.requests.filter((req) => req.pathname === '/v1/work-items')).toHaveLength(1);
    first.unmount();
    resetAllStores();

    const failing = createMockServer();
    let fail = true;
    failing.setIntercept((req) =>
      fail && req.method === 'GET' && req.pathname === '/v1/work-items'
        ? failing.apiError(500, 'internal', 'Something went wrong on our side.')
        : null,
    );
    const second = renderServerItems(failing);
    expect(await screen.findByText('Could not load work')).toBeTruthy();
    expect(screen.getByText('Something went wrong on our side.')).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Review onboarding copy')).toBeTruthy();
    expect(failing.requests.filter((req) => req.pathname === '/v1/work-items')).toHaveLength(2);
    second.unmount();
    resetAllStores();

    const empty = createMockServer();
    empty.state.details.clear();
    renderServerItems(empty);
    expect(await screen.findByText('No work here yet.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'New work' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Create work' })).toBeTruthy();
  });

  it('moves work on the board only after a confirmed response and keeps refused cards in place', async () => {
    const server = createMockServer();
    renderServerItems(server);
    await screen.findByText('Review onboarding copy');
    fireEvent.click(screen.getByRole('button', { name: 'Board' }));

    const epicMove = screen.getByLabelText('Move WRK-1') as HTMLSelectElement;
    expect(epicMove.disabled).toBe(true);
    expect(screen.getByText('Epic status follows its children.')).toBeTruthy();

    const taskMove = screen.getByLabelText('Move WRK-2') as HTMLSelectElement;
    fireEvent.change(taskMove, { target: { value: 'done' } });
    await waitFor(() => {
      const post = calls(server, 'POST', `/v1/work-items/${TASK_ID}/transition`)[0];
      expect(post?.body).toEqual({ expectedVersion: 1, category: 'done' });
      expect(post?.headers['idempotency-key']).toBeTruthy();
    });
    await waitFor(() => expect((screen.getByLabelText('Move WRK-2') as HTMLSelectElement).value).toBe('done'));

    const standaloneMove = screen.getByLabelText('Move WRK-4') as HTMLSelectElement;
    fireEvent.change(standaloneMove, { target: { value: 'in_progress' } });
    await waitFor(() => expect(calls(server, 'POST', '/v1/work-items/').length).toBe(2));

    server.setIntercept((req) =>
      req.method === 'POST' && req.pathname.endsWith('/transition')
        ? server.apiError(409, 'conflict', 'The request conflicts with the current state.')
        : null,
    );
    fireEvent.change(screen.getByLabelText('Move WRK-4'), { target: { value: 'done' } });
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('The request conflicts with the current state.');
    await waitFor(() =>
      expect((screen.getByLabelText('Move WRK-4') as HTMLSelectElement).value).toBe('in_progress'),
    );
    expect((server.state.details.get('0193b2c4-6666-7666-8666-666666666664')!).category).toBe('in_progress');
    expect(calls(server, 'POST', '/v1/work-items/').length).toBe(3);
  });

  it('creates work in product context with a direct product link and retries the same body idempotently', async () => {
    const server = createMockServer();
    const user = userEvent.setup();
    const view = renderServerItems(server, { props: { productId: PRODUCT_1 } });
    await screen.findByText('Review onboarding copy');

    await user.click(screen.getByRole('button', { name: 'New work' }));
    const dialog = await screen.findByRole('dialog', { name: 'New work' });
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Launch checklist' } });
    expect((within(dialog).getByLabelText('Project') as HTMLSelectElement).value).toBe('');
    expect(within(dialog).getByRole('checkbox', { name: 'Achilles' }).getAttribute('aria-checked')).toBe('true');
    await user.selectOptions(within(dialog).getByLabelText('Priority'), 'urgent');

    server.setIntercept((req) =>
      req.method === 'POST' && req.pathname === '/v1/work-items'
        ? server.apiError(500, 'internal', 'Something went wrong on our side.')
        : null,
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create work' }));
    expect(await within(dialog).findByRole('alert')).toBeTruthy();
    expect((within(dialog).getByLabelText('Title') as HTMLInputElement).value).toBe('Launch checklist');
    expect(view.calls).toEqual([]);

    server.setIntercept(null);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expect(calls(server, 'POST', '/v1/work-items')).toHaveLength(2));
    const posts = calls(server, 'POST', '/v1/work-items');
    expect(posts[0]!.headers['idempotency-key']).toBeTruthy();
    expect(posts[0]!.headers['idempotency-key']).toBe(posts[1]!.headers['idempotency-key']);
    expect(posts[1]!.body).toMatchObject({
      title: 'Launch checklist',
      typeKey: 'task',
      projectId: null,
      productIds: [PRODUCT_1],
      priority: 'urgent',
      assigneeId: OWNER_ID,
    });
    await waitFor(() => expect(view.calls.length).toBe(1));
    const createdId = view.calls[0]!;
    expect(createdId).toBeTruthy();
    expect(await screen.findByRole('complementary', { name: /WRK-5 details/ })).toBeTruthy();
    expect(await screen.findByDisplayValue('Launch checklist')).toBeTruthy();

    expectAbsent(screen.queryByRole('dialog', { name: 'New work' }));
  });

  it('defaults creation to the project context and sends explicit no-team values', async () => {
    const server = createMockServer({ role: 'member' });
    const user = userEvent.setup();
    renderServerItems(server, { props: { projectId: PROJECT_1 } });
    await screen.findByText('Review onboarding copy');
    await user.click(screen.getByRole('button', { name: 'New work' }));
    const dialog = await screen.findByRole('dialog', { name: 'New work' });
    expect((within(dialog).getByLabelText('Project') as HTMLSelectElement).value).toBe(PROJECT_1);
    expect(within(dialog).getByRole('checkbox', { name: 'Achilles' }).getAttribute('aria-checked')).toBe('false');
    expect((within(dialog).getByLabelText('Team') as HTMLSelectElement).value).toBe('');
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Scoped task' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expect(calls(server, 'POST', '/v1/work-items')).toHaveLength(1));
    expect(calls(server, 'POST', '/v1/work-items')[0]!.body).toMatchObject({
      projectId: PROJECT_1,
      teamId: null,
      productIds: [],
      assigneeId: '0193b2c4-1111-7111-8111-111111111111',
    });
  });

  it('lets an explicit status replace the open-work default', async () => {
    const server = createMockServer();
    renderServerItems(server, { props: { openOnly: true } });
    await screen.findByText('Review onboarding copy');
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Status'), { target: { value: 'done' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /Apply/ }));
    expect(await screen.findByText('Ship brief')).toBeTruthy();
    expectAbsent(screen.queryByText('Review onboarding copy'));
  });

  it('creates unassigned work, filters by isUnassigned, groups by Assignee and bulk-clears assignee', async () => {
    const server = createMockServer();
    const user = userEvent.setup();
    renderServerItems(server, {});
    await screen.findByText('Review onboarding copy');

    await user.click(screen.getByRole('button', { name: 'New work' }));
    const dialog = await screen.findByRole('dialog', { name: 'New work' });
    const assigneeSelect = within(dialog).getByLabelText('Assignee') as HTMLSelectElement;
    expect(assigneeSelect.options[0]?.textContent).toBe('Unassigned');
    expect(assigneeSelect.value).toBe(OWNER_ID);
    await user.selectOptions(assigneeSelect, '');
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Open pool item' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expect(calls(server, 'POST', '/v1/work-items')).toHaveLength(1));
    expect(calls(server, 'POST', '/v1/work-items')[0]!.body).toMatchObject({
      title: 'Open pool item',
      assigneeId: null,
    });
    await waitFor(() => expectAbsent(screen.queryByRole('dialog', { name: 'New work' })));

    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    const filterDialog = await screen.findByRole('dialog', { name: 'Filter work' });
    fireEvent.change(within(filterDialog).getByLabelText('Assignee'), { target: { value: '__none__' } });
    fireEvent.click(within(filterDialog).getByRole('button', { name: /Apply/ }));
    await waitFor(() =>
      expect(
        calls(server, 'GET', '/v1/work-items').some((req) => req.search.get('isUnassigned') === 'true'),
      ).toBe(true),
    );
    const grid = await screen.findByRole('treegrid', { name: 'Work items' });
    expect(await within(grid).findByText('Open pool item')).toBeTruthy();
    expectAbsent(within(grid).queryByText('Review onboarding copy'));

    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    await within(await screen.findByRole('treegrid', { name: 'Work items' })).findByText('Review onboarding copy');
    fireEvent.click(screen.getByRole('button', { name: 'Display options' }));
    const displayDialog = await screen.findByRole('dialog');
    fireEvent.change(within(displayDialog).getByLabelText('Group by'), { target: { value: 'Assignee' } });
    fireEvent.click(within(displayDialog).getByRole('button', { name: 'Done' }));
    expect(await screen.findByRole('region', { name: 'Unassigned' })).toBeTruthy();

    // Clear grouping and bulk-clear assignee on WRK-2.
    fireEvent.click(screen.getByRole('button', { name: 'Display options' }));
    const displayDialog2 = await screen.findByRole('dialog');
    fireEvent.change(within(displayDialog2).getByLabelText('Group by'), { target: { value: 'None' } });
    fireEvent.click(within(displayDialog2).getByRole('button', { name: 'Done' }));

    fireEvent.click(screen.getByRole('button', { name: /Bulk edit/ }));
    const bulkDialog = await screen.findByRole('dialog', { name: 'Bulk edit' });
    fireEvent.click(within(bulkDialog).getByRole('checkbox', { name: /Bulk select WRK-2/ }));
    fireEvent.change(within(bulkDialog).getByLabelText('Assignee'), { target: { value: '__none__' } });
    fireEvent.click(within(bulkDialog).getByRole('button', { name: 'Apply changes' }));
    await waitFor(() => expect(calls(server, 'POST', '/v1/work-items/bulk-edit')).toHaveLength(1));
    expect(calls(server, 'POST', '/v1/work-items/bulk-edit')[0]!.body).toMatchObject({
      changes: { assigneeId: null },
    });
    expect(server.state.details.get('0193b2c4-6666-7666-8666-666666666662')?.assigneeId).toBeNull();
  });

  it('reorders via Manual order (sort=rank), serializes quick moves, rolls back on refusal, clears stale optimistic order, and hides menu outside Manual order', async () => {
    const server = createMockServer();
    const user = userEvent.setup();
    renderServerItems(server, { props: { backlog: true } });
    await screen.findByText('Review onboarding copy');

    // Backlog defaults to sort=rank.
    expect(calls(server, 'GET', '/v1/work-items').some((req) => req.search.get('sort') === 'rank')).toBe(true);
    const rowIds = () =>
      [...document.querySelectorAll('[data-work-id]')].map((el) => el.getAttribute('data-work-id'));

    // Queue two quick moves back-to-back while the first rank request is held pending.
    let releaseFirst!: () => void;
    let firstHeld = true;
    server.setIntercept(async (req) => {
      if (req.method === 'POST' && req.pathname.endsWith('/rank') && firstHeld) {
        firstHeld = false;
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return null;
    });

    await user.click(screen.getByRole('button', { name: 'Order actions for WRK-3' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Move up' }));
    await user.click(screen.getByRole('button', { name: 'Order actions for WRK-3' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Move down' }));
    releaseFirst();

    await waitFor(() =>
      expect(
        calls(server, 'POST', '/v1/work-items/').filter((req) => req.pathname.endsWith('/rank')),
      ).toHaveLength(2),
    );
    const rankCalls = calls(server, 'POST', '/v1/work-items/').filter((req) => req.pathname.endsWith('/rank'));
    expect(rankCalls[0]!.body).toEqual({ beforeId: '0193b2c4-6666-7666-8666-666666666662' });
    expect(rankCalls[1]!.body).toEqual({ afterId: '0193b2c4-6666-7666-8666-666666666662' });
    server.setIntercept(null);

    // Server refusal rolls back the DOM row order and shows an alert.
    const orderBeforeConflict = rowIds();
    server.setIntercept((req) =>
      req.method === 'POST' && req.pathname.endsWith('/rank')
        ? server.apiError(409, 'conflict', 'The request conflicts with the current state.')
        : null,
    );
    await user.click(screen.getByRole('button', { name: 'Order actions for WRK-3' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Move up' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('The request conflicts with the current state.');
    await waitFor(() => expect(rowIds()).toEqual(orderBeforeConflict));
    server.setIntercept(null);

    // Grouping in Manual order disables reorder with grouping-specific message (not "Clear filters").
    fireEvent.click(screen.getByRole('button', { name: 'Display options' }));
    const groupDialog = await screen.findByRole('dialog');
    fireEvent.change(within(groupDialog).getByLabelText('Group by'), { target: { value: 'Assignee' } });
    fireEvent.click(within(groupDialog).getByRole('button', { name: 'Done' }));
    await user.click(screen.getByRole('button', { name: 'Order actions for WRK-3' }));
    expect(await screen.findByText('Turn off grouping to reorder work.')).toBeTruthy();
    await user.keyboard('{Escape}');

    // Turn off grouping and apply a filter -> disabled with filter reason.
    fireEvent.click(screen.getByRole('button', { name: 'Display options' }));
    const ungroupDialog = await screen.findByRole('dialog');
    fireEvent.change(within(ungroupDialog).getByLabelText('Group by'), { target: { value: 'None' } });
    fireEvent.click(within(ungroupDialog).getByRole('button', { name: 'Done' }));
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    const filterDialog = await screen.findByRole('dialog', { name: 'Filter work' });
    fireEvent.change(within(filterDialog).getByLabelText('Priority'), { target: { value: 'high' } });
    fireEvent.click(within(filterDialog).getByRole('button', { name: /Apply/ }));
    await screen.findByRole('button', { name: 'Reset' });
    await user.click(screen.getByRole('button', { name: 'Order actions for WRK-2' }));
    expect(await screen.findByText('Clear filters to reorder work.')).toBeTruthy();
    await user.keyboard('{Escape}');
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    await screen.findByText('Ship brief');

    // Item 1: if server returns a different order after rank refetch, stale optimistic order clears and never overrides Due date sort.
    let dropRankServerSide = true;
    server.setIntercept((req) => {
      if (req.method === 'POST' && req.pathname.endsWith('/rank') && dropRankServerSide) {
        dropRankServerSide = false;
        return new Response(null, { status: 204 });
      }
      return null;
    });
    const serverOrderBefore = rowIds();
    await user.click(screen.getByRole('button', { name: 'Order actions for WRK-3' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Move up' }));
    await waitFor(() => expect(rowIds()).toEqual(serverOrderBefore));
    server.setIntercept(null);

    // Item 14: switching sort to Due date removes the reorder menu from rows completely.
    fireEvent.click(screen.getByRole('button', { name: 'Display options' }));
    const displayDialog = await screen.findByRole('dialog');
    fireEvent.change(within(displayDialog).getByLabelText('Sort by'), { target: { value: 'Due date' } });
    fireEvent.click(within(displayDialog).getByRole('button', { name: 'Done' }));
    await waitFor(() =>
      expect(calls(server, 'GET', '/v1/work-items').some((req) => req.search.get('sort') === 'dueOn')).toBe(true),
    );
    expectAbsent(screen.queryByRole('button', { name: 'Order actions for WRK-3' }));
  });

  it('sends queued rank moves even after switching sort while the first move is in flight', async () => {
    const server = createMockServer();
    const user = userEvent.setup();
    renderServerItems(server, { props: { backlog: true } });
    await screen.findByText('Review onboarding copy');

    let releaseFirst!: () => void;
    let firstHeld = true;
    server.setIntercept(async (req) => {
      if (req.method === 'POST' && req.pathname.endsWith('/rank') && firstHeld) {
        firstHeld = false;
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return null;
    });

    await user.click(screen.getByRole('button', { name: 'Order actions for WRK-3' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Move up' }));
    await user.click(screen.getByRole('button', { name: 'Order actions for WRK-3' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Move down' }));

    // Switch sort before releasing the first rank call.
    fireEvent.click(screen.getByRole('button', { name: 'Display options' }));
    const displayDialog = await screen.findByRole('dialog');
    fireEvent.change(within(displayDialog).getByLabelText('Sort by'), { target: { value: 'Due date' } });
    fireEvent.click(within(displayDialog).getByRole('button', { name: 'Done' }));
    await waitFor(() =>
      expect(calls(server, 'GET', '/v1/work-items').some((req) => req.search.get('sort') === 'dueOn')).toBe(true),
    );

    releaseFirst();
    await waitFor(() =>
      expect(
        calls(server, 'POST', '/v1/work-items/').filter((req) => req.pathname.endsWith('/rank')),
      ).toHaveLength(2),
    );
    const rankCalls = calls(server, 'POST', '/v1/work-items/').filter((req) => req.pathname.endsWith('/rank'));
    expect(rankCalls[0]!.body).toEqual({ beforeId: '0193b2c4-6666-7666-8666-666666666662' });
    expect(rankCalls[1]!.body).toEqual({ afterId: '0193b2c4-6666-7666-8666-666666666662' });
    server.setIntercept(null);
  });

  it('still sends a move made after a sort change when the older move is refused', async () => {
    const server = createMockServer();
    const user = userEvent.setup();
    renderServerItems(server, { props: { backlog: true } });
    await screen.findByText('Review onboarding copy');
    const sortBy = async (value: string) => {
      fireEvent.click(screen.getByRole('button', { name: 'Display options' }));
      const dialog = await screen.findByRole('dialog');
      fireEvent.change(within(dialog).getByLabelText('Sort by'), { target: { value } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    };
    const rankPaths = () =>
      calls(server, 'POST', '/v1/work-items/').map((req) => req.pathname).filter((path) => path.endsWith('/rank'));

    let refuseFirst!: () => void;
    let firstHeld = true;
    server.setIntercept(async (req) => {
      if (req.method === 'POST' && req.pathname.endsWith('/rank') && firstHeld) {
        firstHeld = false;
        await new Promise<void>((resolve) => {
          refuseFirst = resolve;
        });
        return Response.json(
          { error: { code: 'conflict', message: 'Changed elsewhere.', requestId: 'req-rank' } },
          { status: 409 },
        );
      }
      return null;
    });

    await user.click(screen.getByRole('button', { name: 'Order actions for WRK-3' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Move up' }));
    await sortBy('Due date');
    await waitFor(() => expectAbsent(screen.queryByRole('button', { name: 'Order actions for WRK-3' })));
    await sortBy('Manual order');
    await user.click(await screen.findByRole('button', { name: 'Order actions for WRK-2' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Move down' }));
    expect(rankPaths()).toHaveLength(1);

    refuseFirst();
    await waitFor(() => expect(rankPaths()).toHaveLength(2));
    expect(rankPaths()[1]).toContain('0193b2c4-6666-7666-8666-666666666662');
    server.setIntercept(null);
  });

  it('offers closed-by-default Acceptance criteria and row-based Checklist for every work type, enforces limits, and resets between items', async () => {
    const server = createMockServer();
    const user = userEvent.setup();
    renderServerItems(server);
    await screen.findByText('Review onboarding copy');

    fireEvent.click(screen.getByRole('button', { name: 'New work' }));
    const dialog = await screen.findByRole('dialog');

    // Closed at first.
    const acceptanceToggle = within(dialog).getByRole('button', { name: /Acceptance criteria/ });
    const checklistToggle = within(dialog).getByRole('button', { name: /Checklist/ });
    expect(acceptanceToggle.getAttribute('aria-expanded')).toBe('false');
    expect(checklistToggle.getAttribute('aria-expanded')).toBe('false');
    expectAbsent(within(dialog).queryByLabelText('Acceptance criteria'));
    expectAbsent(within(dialog).queryByLabelText('Checklist step 1'));

    // Available for every work type (e.g. Epic).
    fireEvent.change(within(dialog).getByLabelText('Type'), { target: { value: 'epic' } });
    expect(within(dialog).getByRole('button', { name: /Acceptance criteria/ })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: /Checklist/ })).toBeTruthy();

    // Open both and exercise focus + scrollIntoView (Item 15), Enter, Backspace, multi-line paste, button move focus (Item 11), and length limit.
    let scrolled = 0;
    const origScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = () => {
      scrolled += 1;
    };
    try {
      await user.click(acceptanceToggle);
      const acceptanceArea = within(dialog).getByLabelText('Acceptance criteria');
      expect(document.activeElement).toBe(acceptanceArea);
      expect(scrolled).toBeGreaterThanOrEqual(1);
      fireEvent.change(acceptanceArea, {
        target: { value: 'All smoke checks green.' },
      });

      await user.click(checklistToggle);
      const step1 = within(dialog).getByLabelText('Checklist step 1');
      expect(document.activeElement).toBe(step1);
      expect(scrolled).toBeGreaterThanOrEqual(2);
    } finally {
      HTMLElement.prototype.scrollIntoView = origScroll;
    }
    const step1 = within(dialog).getByLabelText('Checklist step 1');
    await user.type(step1, 'First{Enter}');
    const step2 = await within(dialog).findByLabelText('Checklist step 2');
    expect(document.activeElement).toBe(step2);

    // Backspace in empty row removes it and focuses row 1.
    fireEvent.keyDown(step2, { key: 'Backspace' });
    await waitFor(() => expectAbsent(within(dialog).queryByLabelText('Checklist step 2')));
    expect(document.activeElement).toBe(within(dialog).getByLabelText('Checklist step 1'));

    // Clear row 1 and paste multi-line text -> creates 3 rows.
    fireEvent.change(within(dialog).getByLabelText('Checklist step 1'), { target: { value: '' } });
    fireEvent.paste(within(dialog).getByLabelText('Checklist step 1'), {
      clipboardData: { getData: () => 'Draft spec\nReview with QA\nShip release' },
    });
    expect((within(dialog).getByLabelText('Checklist step 1') as HTMLInputElement).value).toBe('Draft spec');
    expect((within(dialog).getByLabelText('Checklist step 2') as HTMLInputElement).value).toBe('Review with QA');
    expect((within(dialog).getByLabelText('Checklist step 3') as HTMLInputElement).value).toBe('Ship release');

    // Moving step 2 up to first position via button keeps focus on moved row (never document.body).
    await user.click(within(dialog).getByRole('button', { name: 'Move step 2 up' }));
    expect(document.activeElement).toBe(within(dialog).getByLabelText('Checklist step 1'));
    expect((within(dialog).getByLabelText('Checklist step 1') as HTMLInputElement).value).toBe('Review with QA');
    // Move it back down to row 2, then keyboard Alt+ArrowUp moves step 3 up to position 2.
    await user.click(within(dialog).getByRole('button', { name: 'Move step 1 down' }));
    fireEvent.keyDown(within(dialog).getByLabelText('Checklist step 3'), {
      key: 'ArrowUp',
      altKey: true,
    });
    expect((within(dialog).getByLabelText('Checklist step 2') as HTMLInputElement).value).toBe('Ship release');
    expect((within(dialog).getByLabelText('Checklist step 3') as HTMLInputElement).value).toBe('Review with QA');

    // Enforce 160-character limit with a clear message.
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Epic with steps' } });
    fireEvent.change(within(dialog).getByLabelText('Checklist step 1'), {
      target: { value: 'x'.repeat(165) },
    });
    expect(within(dialog).getByText(/160 characters or fewer/)).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Create work' }));
    expect(calls(server, 'POST', '/v1/work-items')).toHaveLength(0);

    // Fix length and submit.
    fireEvent.change(within(dialog).getByLabelText('Checklist step 1'), {
      target: { value: 'Draft spec' },
    });
    await user.click(within(dialog).getByRole('button', { name: 'Create work' }));

    await waitFor(() => expect(calls(server, 'POST', '/v1/work-items')).toHaveLength(1));
    const posted = calls(server, 'POST', '/v1/work-items')[0]!.body as Record<string, unknown>;
    expect(posted.typeKey).toBe('epic');
    expect(posted.acceptance).toBe('All smoke checks green.');
    expect(posted.checklist).toEqual(['Draft spec', 'Ship release', 'Review with QA']);

    // Reopen dialog: optional sections start closed and remember nothing.
    fireEvent.click(screen.getByRole('button', { name: 'New work' }));
    const secondDialog = await screen.findByRole('dialog');
    expect(
      within(secondDialog).getByRole('button', { name: /Acceptance criteria/ }).getAttribute('aria-expanded'),
    ).toBe('false');
    expect(
      within(secondDialog).getByRole('button', { name: /Checklist/ }).getAttribute('aria-expanded'),
    ).toBe('false');
    expectAbsent(within(secondDialog).queryByLabelText('Acceptance criteria'));
    await user.click(within(secondDialog).getByRole('button', { name: /Checklist/ }));
    expect((within(secondDialog).getByLabelText('Checklist step 1') as HTMLInputElement).value).toBe('');
  });

  it('mock server enforces checklist, acceptance, and archived-project rank limits', async () => {
    const server = createMockServer();
    const post = (path: string, body: unknown) =>
      server.fetch(path, { method: 'POST', body: JSON.stringify(body) });

    const tooManySteps = await post('/v1/work-items', {
      title: 'Over 100 steps',
      typeKey: 'task',
      checklist: Array.from({ length: 101 }, (_, i) => `Step ${i}`),
    });
    expect(tooManySteps.status).toBe(400);

    const tooLongStep = await post('/v1/work-items', {
      title: 'Step too long',
      typeKey: 'task',
      checklist: ['x'.repeat(161)],
    });
    expect(tooLongStep.status).toBe(400);

    const tooLongAcceptance = await post('/v1/work-items', {
      title: 'Acceptance too long',
      typeKey: 'task',
      acceptance: 'a'.repeat(10_001),
    });
    expect(tooLongAcceptance.status).toBe(400);

    server.state.projects[0]!.state = 'archived';
    const archivedRank = await post('/v1/work-items/0193b2c4-6666-7666-8666-666666666663/rank', {
      beforeId: '0193b2c4-6666-7666-8666-666666666662',
    });
    expect(archivedRank.status).toBe(409);
  });
});
