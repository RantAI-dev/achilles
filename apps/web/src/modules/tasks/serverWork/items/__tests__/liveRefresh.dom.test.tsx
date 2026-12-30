import { expectAbsent } from '../../../../../test/expectAbsent';
import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { resetAllStores } from '../../../../../store/resetRegistry';
import { groupSummaries } from '../grouping';
import { refreshLiveWork } from '../../liveRefresh';
import { renderServerItems } from './harness';
import { createMockServer, COMMENT_1, OWNER_ID, PROJECT_1, TASK_ID } from './mockServer';

const DETAIL = `/v1/work-items/${TASK_ID}`;

afterEach(() => {
  setVisibility(undefined);
  setSystemTime();
  resetAllStores();
});

function setVisibility(value: 'hidden' | undefined) {
  if (value) Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
  else delete (document as unknown as Record<string, unknown>).visibilityState;
}

type Server = ReturnType<typeof createMockServer>;
type View = ReturnType<typeof renderServerItems>;

const reads = (server: Server, pathname: string) =>
  server.requests.filter((req) => req.method === 'GET' && req.pathname === pathname).length;

/** As if `seconds` had passed since the last read. */
async function later(view: View, seconds: number) {
  await act(async () => {
    refreshLiveWork(view.queryClient, { now: Date.now() + seconds * 1000 });
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

async function openTask(server: Server) {
  const view = renderServerItems(server, { props: { itemId: TASK_ID } });
  const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
  const title = (await within(aside).findByLabelText('Title')) as HTMLTextAreaElement;
  await within(aside).findByText('Please double-check the pricing copy.');
  await waitFor(() => expect(view.queryClient.isFetching()).toBe(0));
  return { view, aside, title };
}

function changeElsewhere(server: Server, changes: Record<string, unknown>) {
  const row = server.state.details.get(TASK_ID)!;
  Object.assign(row, changes);
  row.version += 1;
}

function commentElsewhere(server: Server, body: string) {
  const rows = server.state.comments.get(TASK_ID)!;
  const first = rows.find((row) => row.id === COMMENT_1)!;
  server.state.comments.set(TASK_ID, [...rows, { ...first, id: `${COMMENT_1}-2`, actorId: OWNER_ID, body }]);
}

const patches = (server: Server) => server.requests.filter((req) => req.method === 'PATCH');

describe('open Work follows changes made by others', () => {
  it('shows them in the open item and list while typed text stays', async () => {
    const server = createMockServer();
    const { view, aside, title } = await openTask(server);
    const comment = within(aside).getByLabelText('Comment') as HTMLTextAreaElement;
    fireEvent.change(comment, { target: { value: 'half a sentence' } });
    fireEvent.change(title, { target: { value: 'My unsaved title' } });
    title.focus();

    changeElsewhere(server, { priority: 'urgent', description: 'Rewritten by a colleague' });
    commentElsewhere(server, 'Colleague says hello');
    await later(view, 16);

    expect(await within(aside).findByText('Colleague says hello')).toBeTruthy();
    expect((within(aside).getByLabelText('Priority') as HTMLSelectElement).value).toBe('urgent');
    expect((within(aside).getByLabelText('Description') as HTMLTextAreaElement).value).toBe('Rewritten by a colleague');
    expect(title.value).toBe('My unsaved title');
    expect(comment.value).toBe('half a sentence');
    expect(document.activeElement === title).toBe(true);

    fireEvent.click(within(aside).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(patches(server)).toHaveLength(1));
    expect(patches(server)[0]!.body).toEqual({ expectedVersion: 2, changes: { title: 'My unsaved title' } });
  });

  it('refuses to overwrite a field both sides changed until it was reviewed', async () => {
    const server = createMockServer();
    const { view, aside, title } = await openTask(server);
    fireEvent.change(title, { target: { value: 'My title' } });
    changeElsewhere(server, { title: 'Their title' });
    await later(view, 16);
    expect(title.value).toBe('My title');

    fireEvent.click(within(aside).getByRole('button', { name: 'Save changes' }));
    expect(await within(aside).findByText(/Latest values were loaded/)).toBeTruthy();
    expect(patches(server)[0]!.body).toMatchObject({ expectedVersion: 1 });
    fireEvent.click(within(aside).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(patches(server)).toHaveLength(2));
    expect(patches(server)[1]!.body).toEqual({ expectedVersion: 2, changes: { title: 'My title' } });
  });

  it('reads at once when the window gets the focus back, and not at all while hidden', async () => {
    const server = createMockServer();
    const { view, aside } = await openTask(server);
    const before = server.requests.length;

    setVisibility('hidden');
    await later(view, 600);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(server.requests.length).toBe(before);

    setVisibility(undefined);
    // The reader was away for longer than the gap between two reads on return.
    setSystemTime(Date.now() + 6_000);
    commentElsewhere(server, 'Seen on return');
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(await within(aside).findByText('Seen on return')).toBeTruthy();
  });

  it('waits while a card is dragged or a dialog is open', async () => {
    const server = createMockServer();
    const { view } = await openTask(server);
    const before = reads(server, DETAIL);

    fireEvent.dragStart(document.body);
    await later(view, 31);
    expect(reads(server, DETAIL)).toBe(before);
    fireEvent.dragEnd(document.body);

    const dialog = document.body.appendChild(document.createElement('div'));
    dialog.setAttribute('role', 'dialog');
    await later(view, 31);
    expect(reads(server, DETAIL)).toBe(before);
    dialog.remove();

    await later(view, 31);
    expect(reads(server, DETAIL)).toBe(before + 1);
  });

  it('keeps the shown item quietly when a read fails, and drops it when access is gone', async () => {
    const server = createMockServer();
    const { view, aside, title } = await openTask(server);
    server.setIntercept((req) => (req.pathname === DETAIL ? server.apiError(500, 'internal_error', 'No.') : null));
    await later(view, 16);
    expect(title.value).toBe('Review onboarding copy');
    expectAbsent(within(aside).queryByRole('alert'));

    server.setIntercept((req) => (req.pathname === DETAIL ? server.apiError(404, 'not_found', 'No.') : null));
    await later(view, 32);
    expect(await screen.findByText('Work item unavailable')).toBeTruthy();
  });

  it('adds a new page to a fully loaded list without a loading state, and reads long lists less often', async () => {
    const server = createMockServer({ pageSize: 2 });
    const view = renderServerItems(server, { props: { projectId: PROJECT_1 } });
    await screen.findByText('Review onboarding copy');
    await waitFor(() => expect(view.queryClient.isFetching()).toBe(0));
    const listReads = () => reads(server, '/v1/work-items');
    const pages = listReads();
    expect(pages).toBeGreaterThan(0);

    const source = server.state.details.get(TASK_ID)!;
    for (let index = 0; index < 2 * pages; index += 1) {
      const id = `${TASK_ID}-${index}`;
      server.state.details.set(id, { ...source, id, key: `WRK-9${index}`, title: `Added elsewhere ${index}`, parentId: null });
    }
    let loading = false;
    const watcher = new MutationObserver(() => {
      loading ||= screen.queryByRole('status', { name: /Loading/ }) !== null || document.body.textContent!.includes('Loading all matching work');
    });
    watcher.observe(document.body, { subtree: true, childList: true });
    await later(view, 200);
    expect(await screen.findByText(`Added elsewhere ${2 * pages - 1}`)).toBeTruthy();
    watcher.disconnect();
    expect(loading).toBe(false);

    // Three pages or more: nothing is due after the usual half minute.
    await waitFor(() => expect(view.queryClient.isFetching()).toBe(0));
    const settled = listReads();
    await later(view, 31);
    expect(listReads()).toBe(settled);
  });
});

describe('saving and reviewing while Work moves underneath', () => {
  const field = (aside: HTMLElement, label: string) => within(aside).getByLabelText(label) as HTMLTextAreaElement;
  const save = (aside: HTMLElement) => fireEvent.click(within(aside).getByRole('button', { name: 'Save changes' }));

  it('keeps what is typed during a save, and does not put an older answer over a newer copy', async () => {
    const server = createMockServer();
    const { aside, title } = await openTask(server);
    let answer: () => void = () => {};
    const gate = new Promise<void>((resolve) => { answer = resolve; });
    server.setIntercept(async (req) => {
      if (req.method !== 'PATCH') return null;
      changeElsewhere(server, (req.body as { changes: Record<string, unknown> }).changes);
      const saved = server.json(server.state.details.get(TASK_ID)!);
      await gate;
      return saved;
    });
    fireEvent.change(title, { target: { value: 'First title' } });
    save(aside);
    await waitFor(() => expect(patches(server)).toHaveLength(1));

    fireEvent.change(title, { target: { value: 'Second title' } });
    fireEvent.change(field(aside, 'Description'), { target: { value: 'Typed during the save' } });
    changeElsewhere(server, { priority: 'urgent' });
    await act(async () => { answer(); });
    expect(await within(aside).findByText('Changes saved.')).toBeTruthy();

    expect(title.value).toBe('Second title');
    expect(field(aside, 'Description').value).toBe('Typed during the save');
    await waitFor(() => expect(field(aside, 'Priority').value).toBe('urgent'));
    server.setIntercept(() => null);
    save(aside);
    await waitFor(() => expect(patches(server)).toHaveLength(2));
    expect(patches(server)[1]!.body).toEqual({
      expectedVersion: 3,
      changes: { title: 'Second title', description: 'Typed during the save' },
    });
  });

  it('needs no extra review once a field both sides changed was matched by hand', async () => {
    const server = createMockServer();
    const { view, aside, title } = await openTask(server);
    fireEvent.change(title, { target: { value: 'My title' } });
    fireEvent.change(field(aside, 'Description'), { target: { value: 'My description' } });
    changeElsewhere(server, { title: 'Their title' });
    await later(view, 16);
    fireEvent.change(title, { target: { value: 'Their title' } });
    save(aside);
    await waitFor(() => expect(patches(server)).toHaveLength(1));
    expect(patches(server)[0]!.body).toEqual({ expectedVersion: 2, changes: { description: 'My description' } });
  });

  it('drops the comments and history that were read once access is refused', async () => {
    const server = createMockServer();
    const { view, aside } = await openTask(server);
    server.setIntercept((req) =>
      req.method === 'GET' && /\/(comments|history)$/.test(req.pathname)
        ? server.apiError(403, 'permission_denied', 'No.')
        : null,
    );
    await later(view, 16);
    expect(await within(aside).findByText('Comments are not available.')).toBeTruthy();
    expect(await within(aside).findByText('History is not available.')).toBeTruthy();
    expectAbsent(within(aside).queryByText('Please double-check the pricing copy.'));
  });

  it('reads once when a return to the tab fires both events', async () => {
    const server = createMockServer();
    const { view } = await openTask(server);
    const before = reads(server, DETAIL);
    setSystemTime(Date.now() + 6_000);
    for (const event of [() => document.dispatchEvent(new Event('visibilitychange')), () => window.dispatchEvent(new Event('focus'))]) {
      await act(async () => {
        event();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      await waitFor(() => expect(view.queryClient.isFetching()).toBe(0));
    }
    expect(reads(server, DETAIL)).toBe(before + 1);
  });

  it('moves with the version the dialog opened on, then with the reviewed one', async () => {
    const server = createMockServer();
    // Only an item with no parent and no child can move.
    for (const row of server.state.details.values()) {
      if (row.id === TASK_ID || row.parentId === TASK_ID) row.parentId = null;
    }
    const { view, aside } = await openTask(server);
    fireEvent.click(within(aside).getByRole('button', { name: 'Move work' }));
    const dialog = await screen.findByRole('dialog');
    // A read that was already on its way lands after the dialog opened.
    changeElsewhere(server, { description: 'Moved by a colleague' });
    await act(async () => { await view.queryClient.refetchQueries({ type: 'active' }); });
    const moves = () => server.requests.filter((req) => req.pathname === `${DETAIL}/move`);
    const submit = () => fireEvent.click(within(dialog).getByRole('button', { name: 'Move work' }));

    submit();
    await waitFor(() => expect(moves()).toHaveLength(1));
    expect(moves()[0]!.body).toMatchObject({ expectedVersion: 1 });
    expect(await within(dialog).findByText(/Latest values were loaded/)).toBeTruthy();
    submit();
    await waitFor(() => expect(moves()).toHaveLength(2));
    expect(moves()[1]!.body).toMatchObject({ expectedVersion: 2 });
  });

  it('names a group with the loading text while the directory is on its way', () => {
    const groups = groupSummaries(
      [{ id: 'w1', assigneeId: 'someone' }] as unknown as Parameters<typeof groupSummaries>[0],
      'Assignee',
      { projects: [], products: [], teams: [], people: [], unknownName: 'Loading name…' },
    );
    expect(groups.map((group) => group.label)).toEqual(['Loading name…']);
  });
});
