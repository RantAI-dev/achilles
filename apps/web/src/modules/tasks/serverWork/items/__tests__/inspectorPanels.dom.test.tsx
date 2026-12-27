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
  MEMBER_ID,
  OWNER_ID,
  PRODUCT_1,
  PROJECT_1,
  STANDALONE_ID,
  TASK_ID,
  TEAM_1,
  CHECK_1,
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

describe('API-mode Work inspector structure and activity', () => {
  it('shows parent, children and epic progress and creates a child in context', async () => {
    const server = createMockServer();
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    expect(((await within(aside).findByLabelText('Parent')) as HTMLSelectElement).value).toBe(EPIC_ID);
    expectAbsent(within(aside).queryByRole('button', { name: 'Move work' }));
    expectAbsent(within(aside).queryByRole('progressbar', { name: 'Child progress' }));

    fireEvent.click(within(aside).getByRole('button', { name: 'Add child' }));
    const dialog = await screen.findByRole('dialog', { name: 'New work' });
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Child research' } });
    expect((within(dialog).getByLabelText('Parent') as HTMLSelectElement).value).toBe(TASK_ID);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expect(calls(server, 'POST', '/v1/work-items')).toHaveLength(1));
    expect(calls(server, 'POST', '/v1/work-items')[0]!.body).toMatchObject({
      title: 'Child research',
      typeKey: 'task',
      projectId: PROJECT_1,
      teamId: TEAM_1,
      parentId: TASK_ID,
      assigneeId: MEMBER_ID,
      productIds: [],
    });

    const childAside = await screen.findByRole('complementary', { name: 'WRK-5 details' });
    expect(((await within(childAside).findByLabelText('Parent')) as HTMLSelectElement).value).toBe(TASK_ID);
    fireEvent.click(within(childAside).getByRole('button', { name: 'Open parent WRK-2' }));
    const taskAside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    expect(await within(taskAside).findByText('0 of 1 done')).toBeTruthy();

    fireEvent.click(within(taskAside).getByRole('button', { name: 'Open parent WRK-1' }));
    const epicAside = await screen.findByRole('complementary', { name: 'WRK-1 details' });
    expect(await within(epicAside).findByText('1 of 2 done')).toBeTruthy();
    expect((within(epicAside).getByLabelText('Status') as HTMLSelectElement).disabled).toBe(true);
    expect(within(epicAside).getAllByText('Epic status follows its children.').length).toBeGreaterThan(0);
    expect(within(epicAside).getByRole('button', { name: 'Add child' })).toBeTruthy();
  });

  it('moves a standalone item with expectedVersion and refreshes from the response', async () => {
    const server = createMockServer();
    renderServerItems(server, { props: { itemId: STANDALONE_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-4 details' });
    await within(aside).findByLabelText('Title');
    fireEvent.click(within(aside).getByRole('button', { name: 'Move work' }));
    const dialog = await screen.findByRole('dialog', { name: 'Move work' });
    fireEvent.change(within(dialog).getByLabelText('Destination project'), { target: { value: PROJECT_1 } });
    fireEvent.change(within(dialog).getByLabelText('Destination team'), { target: { value: TEAM_1 } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move work' }));
    await waitFor(() => expect(calls(server, 'POST', `/v1/work-items/${STANDALONE_ID}/move`)).toHaveLength(1));
    expect(calls(server, 'POST', `/v1/work-items/${STANDALONE_ID}/move`)[0]!.body).toEqual({
      expectedVersion: 1,
      projectId: PROJECT_1,
      teamId: TEAM_1,
    });
    expect(await within(aside).findByText('Work moved.')).toBeTruthy();
    await waitFor(() => expectAbsent(screen.queryByRole('dialog', { name: 'Move work' })));
    expect(server.state.details.get(STANDALONE_ID)?.projectId).toBe(PROJECT_1);
  });

  it('updates direct product links and blockers through replaceLinks and blocks status while blocked', async () => {
    const server = createMockServer();
    const user = userEvent.setup();
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    await within(aside).findByLabelText('Title');

    const product = within(aside).getByRole('checkbox', { name: 'Achilles' });
    await user.click(product);
    fireEvent.click(within(aside).getByRole('button', { name: 'Save product links' }));
    await waitFor(() => expect(calls(server, 'PUT', `/v1/work-items/${TASK_ID}/links`)).toHaveLength(1));
    expect(calls(server, 'PUT', `/v1/work-items/${TASK_ID}/links`)[0]!.body).toEqual({
      expectedVersion: 1,
      productIds: [PRODUCT_1],
      featureIds: [],
      blockedByIds: [],
      relatedIds: [],
      duplicateOfId: null,
    });
    expect(await within(aside).findByText('Product links updated.')).toBeTruthy();

    const addBlocker = within(aside).getByLabelText('Add blocker');
    fireEvent.change(addBlocker, { target: { value: DONE_ID } });
    fireEvent.click(within(aside).getByRole('button', { name: 'Add blocker' }));
    await waitFor(() => expect(calls(server, 'PUT', `/v1/work-items/${TASK_ID}/links`)).toHaveLength(2));
    expect(calls(server, 'PUT', `/v1/work-items/${TASK_ID}/links`)[1]!.body).toMatchObject({
      expectedVersion: 2,
      productIds: [PRODUCT_1],
      blockedByIds: [DONE_ID],
    });
    expect(await within(aside).findByText('Blocker added.')).toBeTruthy();

    fireEvent.change(within(aside).getByLabelText('Add blocker'), { target: { value: STANDALONE_ID } });
    fireEvent.click(within(aside).getByRole('button', { name: 'Add blocker' }));
    await waitFor(() => expect(calls(server, 'PUT', `/v1/work-items/${TASK_ID}/links`)).toHaveLength(3));
    expect(calls(server, 'PUT', `/v1/work-items/${TASK_ID}/links`)[2]!.body).toMatchObject({
      expectedVersion: 3,
      blockedByIds: [DONE_ID, STANDALONE_ID],
    });
    expect(await within(aside).findByText('Blocked by at least one unfinished prerequisite.')).toBeTruthy();
    await waitFor(() => expect((within(aside).getByLabelText('Status') as HTMLSelectElement).disabled).toBe(true));

    fireEvent.click(within(aside).getByRole('button', { name: 'Remove blocker WRK-4' }));
    await waitFor(() => expect(calls(server, 'PUT', `/v1/work-items/${TASK_ID}/links`)).toHaveLength(4));
    expect(calls(server, 'PUT', `/v1/work-items/${TASK_ID}/links`)[3]!.body).toMatchObject({
      expectedVersion: 4,
      blockedByIds: [DONE_ID],
    });
    expect(await within(aside).findByText('Blocker removed.')).toBeTruthy();
    await waitFor(() =>
      expect((within(aside).getByLabelText('Status') as HTMLSelectElement).disabled).toBe(false),
    );
  });

  it('adds, toggles and promotes checklist steps into child work', async () => {
    const server = createMockServer();
    const user = userEvent.setup();
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    const draft = await within(aside).findByRole('checkbox', { name: 'Draft copy' });
    expect(draft.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(draft);
    await waitFor(() => expect(calls(server, 'PATCH', `/v1/work-items/${TASK_ID}/checklist/${CHECK_1}`)).toHaveLength(1));
    expect(calls(server, 'PATCH', `/v1/work-items/${TASK_ID}/checklist/${CHECK_1}`)[0]!.body).toEqual({
      expectedVersion: 1,
      isDone: true,
    });
    await waitFor(() =>
      expect(within(aside).getByRole('checkbox', { name: 'Draft copy' }).getAttribute('aria-checked')).toBe(
        'true',
      ),
    );

    const addStep = within(aside).getByLabelText('Add step');
    fireEvent.change(addStep, { target: { value: 'Ship assets' } });
    await user.click(within(aside).getByRole('button', { name: 'Add' }));
    await waitFor(() =>
      expect(calls(server, 'POST', `/v1/work-items/${TASK_ID}/checklist`)).toHaveLength(1),
    );
    expect(calls(server, 'POST', `/v1/work-items/${TASK_ID}/checklist`)[0]!.body).toEqual({
      expectedVersion: 2,
      text: 'Ship assets',
    });
    expect(await within(aside).findByText('Checklist step added.')).toBeTruthy();
    const promote = await within(aside).findByRole('button', { name: 'Promote Ship assets' });
    fireEvent.click(promote);
    await waitFor(() =>
      expect(
        calls(server, 'POST', `/v1/work-items/${TASK_ID}/checklist/`).filter((req) =>
          req.pathname.endsWith('/promote'),
        ).length,
      ).toBe(1),
    );
    const promoteCall = calls(server, 'POST', `/v1/work-items/${TASK_ID}/checklist/`).find((req) =>
      req.pathname.endsWith('/promote'),
    )!;
    expect(promoteCall.body).toEqual({ expectedVersion: 3 });
    expect(await within(aside).findByText(/Promoted to WRK-\d+\./)).toBeTruthy();
    const openPromoted = await within(aside).findByRole('button', { name: 'Open promoted work' });
    fireEvent.click(openPromoted);
    expect(await screen.findByRole('complementary', { name: /WRK-5 details/ })).toBeTruthy();
  });

  it('renders comments and history and saves watchers only after confirmation', async () => {
    const server = createMockServer();
    const user = userEvent.setup();
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    expect(await within(aside).findByText('Please double-check the pricing copy.')).toBeTruthy();
    expect(within(aside).getByText(/Created/)).toBeTruthy();

    await user.click(within(aside).getByRole('checkbox', { name: 'Jordan Member' }));
    fireEvent.click(within(aside).getByRole('button', { name: 'Save watchers' }));
    await waitFor(() => expect(calls(server, 'PUT', `/v1/work-items/${TASK_ID}/watchers`)).toHaveLength(1));
    const watcherBody = calls(server, 'PUT', `/v1/work-items/${TASK_ID}/watchers`)[0]!.body as { userIds: string[] };
    expect([...watcherBody.userIds].sort()).toEqual([MEMBER_ID, OWNER_ID].sort());
    expect(await within(aside).findByText('Watchers updated.')).toBeTruthy();
    expect([...(server.state.details.get(TASK_ID)?.watcherIds ?? [])].sort()).toEqual(
      [MEMBER_ID, OWNER_ID].sort(),
    );

    const comment = within(aside).getByLabelText('Comment');
    fireEvent.change(comment, { target: { value: 'Looks ready' } });
    fireEvent.click(within(aside).getByRole('button', { name: 'Post comment' }));
    await waitFor(() => expect(calls(server, 'POST', `/v1/work-items/${TASK_ID}/comments`)).toHaveLength(1));
    expect(calls(server, 'POST', `/v1/work-items/${TASK_ID}/comments`)[0]!.body).toEqual({ body: 'Looks ready' });
    expect(await within(aside).findByText('Looks ready')).toBeTruthy();
    expect((within(aside).getByLabelText('Comment') as HTMLTextAreaElement).value).toBe('');
  });

  it('keeps loaded comments, history, and dialog projects when loading more fails and retries with Try again', async () => {
    const server = createMockServer();
    const PROJECT_3 = '0193b2c4-3333-7333-8333-333333333333';
    const existingComments = server.state.comments.get(TASK_ID) ?? [];
    const existingHistory = server.state.history.get(TASK_ID) ?? [];
    let failCommentsNext = true;
    let failHistoryNext = true;
    let failProjectsNext = true;

    server.setIntercept((req) => {
      if (req.method === 'GET' && req.pathname === `/v1/work-items/${TASK_ID}/comments`) {
        if (!req.search.get('cursor')) {
          return server.json({ data: existingComments, nextCursor: '1' });
        }
        if (failCommentsNext) {
          return server.apiError(500, 'internal', 'Something went wrong on our side.');
        }
        return server.json({
          data: [
            {
              id: 'comment-page-2',
              itemId: TASK_ID,
              actorId: OWNER_ID,
              replyToId: null,
              body: 'Second page comment',
              attachmentIds: [],
              createdAt: '2026-12-11T09:00:00.000Z',
              updatedAt: '2026-12-11T09:00:00.000Z',
            },
          ],
          nextCursor: null,
        });
      }
      if (req.method === 'GET' && req.pathname === `/v1/work-items/${TASK_ID}/history`) {
        if (!req.search.get('cursor')) {
          return server.json({ data: existingHistory, nextCursor: '1' });
        }
        if (failHistoryNext) {
          return server.apiError(500, 'internal', 'Something went wrong on our side.');
        }
        return server.json({
          data: [
            {
              id: 'hist-page-2',
              itemId: TASK_ID,
              actorId: OWNER_ID,
              event: 'updated',
              reason: 'Second page history',
              version: 2,
              createdAt: '2026-12-11T09:05:00.000Z',
            },
          ],
          nextCursor: null,
        });
      }
      if (req.method === 'GET' && req.pathname === '/v1/projects') {
        if (!req.search.get('cursor')) {
          return server.json({ data: server.state.projects, nextCursor: '1' });
        }
        if (failProjectsNext) {
          return server.apiError(500, 'internal', 'Something went wrong on our side.');
        }
        return server.json({
          data: [
            {
              ...server.state.projects[0]!,
              id: PROJECT_3,
              key: 'OPS',
              name: 'Ops Rollout',
            },
          ],
          nextCursor: null,
        });
      }
      return null;
    });

    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    expect(await within(aside).findByText('Please double-check the pricing copy.')).toBeTruthy();

    fireEvent.click(within(aside).getByRole('button', { name: 'Load more comments' }));
    const retryComments = await within(aside).findByRole('button', { name: 'Try again' });
    expect(within(aside).getByText('Please double-check the pricing copy.')).toBeTruthy();
    failCommentsNext = false;
    fireEvent.click(retryComments);
    expect(await within(aside).findByText('Second page comment')).toBeTruthy();

    fireEvent.click(within(aside).getByRole('button', { name: 'Load more history' }));
    const retryHistory = await within(aside).findByRole('button', { name: 'Try again' });
    expect(within(aside).getByText(/Created/)).toBeTruthy();
    failHistoryNext = false;
    fireEvent.click(retryHistory);
    expect(await within(aside).findByText(/Second page history/)).toBeTruthy();

    fireEvent.click(within(aside).getByRole('button', { name: 'Add child' }));
    const dialog = await screen.findByRole('dialog', { name: 'New work' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Load more projects' }));
    const retryProjects = await within(dialog).findByRole('button', { name: 'Try again' });
    expect(within(dialog).getByRole('option', { name: 'Q4 Launch' })).toBeTruthy();
    failProjectsNext = false;
    fireEvent.click(retryProjects);
    expect(await within(dialog).findByRole('option', { name: 'Ops Rollout' })).toBeTruthy();
  });

  it('supports comment @mentions, Ctrl+Enter send, MarkdownView highlights, and preserves mentions on failed send', async () => {
    const server = createMockServer();
    server.state.directory.push({
      id: '0193b2c4-1111-7111-8111-222222222222',
      displayName: 'Casey Member',
      email: 'casey@rantai.test',
      role: 'member',
      teamIds: [],
      jobTitle: 'Designer',
    });
    const user = userEvent.setup();
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    const box = (await within(aside).findByLabelText('Comment')) as HTMLTextAreaElement;

    // Type @ to load /mention-candidates and pick Jordan Member.
    await user.type(box, 'Check this @Jor');
    const listbox = await screen.findByRole('listbox', { name: 'People to mention' });
    expect(within(listbox).getByRole('option', { name: /Jordan Member/ })).toBeTruthy();
    expect(server.requests.some((r) => r.pathname === `/v1/work-items/${TASK_ID}/mention-candidates`)).toBe(true);
    await user.keyboard('{Enter}');
    expect(box.value).toBe('Check this @Jordan Member ');

    // Also pick Casey Member, then delete Casey Member from text -> only Jordan Member is sent.
    await user.type(box, '@Cas');
    const listbox2 = await screen.findByRole('listbox', { name: 'People to mention' });
    expect(within(listbox2).getByRole('option', { name: /Casey Member/ })).toBeTruthy();
    await user.keyboard('{Enter}');
    fireEvent.change(box, { target: { value: 'Check this **bold** @Jordan Member please' } });

    // Fail the first send -> text and mentions stay intact.
    server.setIntercept((req) =>
      req.method === 'POST' && req.pathname === `/v1/work-items/${TASK_ID}/comments`
        ? server.apiError(500, 'internal', 'Temporary error')
        : null,
    );
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
    expect(await within(aside).findByRole('alert')).toBeTruthy();
    expect(box.value).toBe('Check this **bold** @Jordan Member please');

    // Retry with Cmd+Enter -> sends mentionIds: [MEMBER_ID] and renders MarkdownView with highlighted mention.
    server.setIntercept(null);
    fireEvent.keyDown(box, { key: 'Enter', metaKey: true });
    await waitFor(() => expect(calls(server, 'POST', `/v1/work-items/${TASK_ID}/comments`)).toHaveLength(2));
    expect(calls(server, 'POST', `/v1/work-items/${TASK_ID}/comments`)[1]!.body).toEqual({
      body: 'Check this **bold** @Jordan Member please',
      mentionIds: [MEMBER_ID],
    });
    await waitFor(() => {
      const highlighted = aside.querySelector(`[data-mention="${MEMBER_ID}"]`);
      expect(highlighted?.textContent).toBe('@Jordan Member');
    });
    expect(aside.querySelector('strong')?.textContent).toBe('bold');
  }, 20000);
});
