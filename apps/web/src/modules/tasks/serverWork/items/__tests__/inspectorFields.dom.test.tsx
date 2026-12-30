import { expectAbsent } from '../../../../../test/expectAbsent';
import { afterEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRuntimeActions } from '../../../../../api/RuntimeProvider';
import { resetAllStores } from '../../../../../store/resetRegistry';
import { renderServerItems } from './harness';
import { createMockServer, ORG_ID, OWNER_ID, GUEST_ID, TASK_ID, MEMBER_ID, STANDALONE_ID } from './mockServer';

const realIntersectionObserver = globalThis.IntersectionObserver;

afterEach(() => {
  globalThis.IntersectionObserver = realIntersectionObserver;
  resetAllStores();
});

function pasteInto(target: Element, options: { text?: string; files?: File[] }) {
  const event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
  const files = options.files ?? [];
  Object.defineProperty(event, 'clipboardData', {
    value: {
      files,
      items: files.map((file) => ({ kind: 'file', getAsFile: () => file })),
      getData(type: string) {
        return type === 'text/plain' ? (options.text ?? '') : '';
      },
    },
  });
  fireEvent(target, event);
}

function apiCalls(server: ReturnType<typeof createMockServer>, method: string, prefix: string) {
  return server.requests.filter(
    (req) =>
      req.method === method &&
      (prefix.endsWith('/') ? req.pathname.startsWith(prefix) : req.pathname === prefix),
  );
}

describe('API-mode Work inspector fields and lifecycle', () => {
  it('loads async detail, renders the resources slot, saves fields, transitions and reopens with a reason', async () => {
    const server = createMockServer();
    const view = renderServerItems(server, {
      props: {
        itemId: TASK_ID,
        renderResources: (item) => <div>Resources for {item.key}</div>,
      },
    });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    const title = (await within(aside).findByLabelText('Title')) as HTMLTextAreaElement;
    expect(title.value).toBe('Review onboarding copy');
    expect(within(aside).getByText('Resources for WRK-2')).toBeTruthy();

    fireEvent.change(title, { target: { value: 'Review onboarding copy v2' } });
    fireEvent.click(within(aside).getByRole('button', { name: 'Edit' }));
    const descBox = await within(aside).findByRole('textbox', { name: 'Description' });
    pasteInto(descBox, { text: ' Updated brief' });
    fireEvent.change(within(aside).getByLabelText('Acceptance criteria'), { target: { value: 'Legal approved' } });
    fireEvent.change(within(aside).getByLabelText('Priority'), { target: { value: 'urgent' } });
    fireEvent.change(within(aside).getByLabelText('Assignee'), { target: { value: OWNER_ID } });
    fireEvent.change(within(aside).getByLabelText('Team'), { target: { value: '__none__' } });
    fireEvent.change(within(aside).getByLabelText('Start date'), { target: { value: '2026-12-05' } });
    fireEvent.change(within(aside).getByLabelText('Due date'), { target: { value: '2026-12-18' } });
    fireEvent.change(within(aside).getByLabelText('Publish date'), { target: { value: '2026-12-19' } });
    fireEvent.change(within(aside).getByLabelText('Labels'), { target: { value: 'launch, legal' } });
    fireEvent.click(within(aside).getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(apiCalls(server, 'PATCH', `/v1/work-items/${TASK_ID}`)).toHaveLength(1));
    expect(apiCalls(server, 'PATCH', `/v1/work-items/${TASK_ID}`)[0]!.body).toEqual({
      expectedVersion: 1,
      changes: {
        title: 'Review onboarding copy v2',
        description: 'Check the onboarding flow. Updated brief',
        acceptance: 'Legal approved',
        priority: 'urgent',
        assigneeId: OWNER_ID,
        teamId: null,
        startOn: '2026-12-05',
        dueOn: '2026-12-18',
        publishOn: '2026-12-19',
        labels: ['launch', 'legal'],
      },
    });
    expect(await within(aside).findByText('Changes saved.')).toBeTruthy();
    expect(server.state.details.get(TASK_ID)?.version).toBe(2);
    expect(server.requests.some((req) => req.pathname === '/v1/work-items' && req.method === 'GET')).toBe(true);

    const status = within(aside).getByLabelText('Status') as HTMLSelectElement;
    fireEvent.change(status, { target: { value: 'in_progress' } });
    await waitFor(() => expect(apiCalls(server, 'POST', `/v1/work-items/${TASK_ID}/transition`)).toHaveLength(1));
    expect(apiCalls(server, 'POST', `/v1/work-items/${TASK_ID}/transition`)[0]!.body).toEqual({
      expectedVersion: 2,
      category: 'in_progress',
      reason: null,
    });
    expect(await within(aside).findByText(/Status changed to/)).toBeTruthy();

    fireEvent.change(within(aside).getByLabelText('Status'), { target: { value: 'done' } });
    await waitFor(() => expect(apiCalls(server, 'POST', `/v1/work-items/${TASK_ID}/transition`)).toHaveLength(2));
    expect(apiCalls(server, 'POST', `/v1/work-items/${TASK_ID}/transition`)[1]!.body).toEqual({
      expectedVersion: 3,
      category: 'done',
      reason: null,
    });
    expect(server.state.details.get(TASK_ID)?.category).toBe('done');

    fireEvent.change(within(aside).getByLabelText('Status'), { target: { value: 'in_review' } });
    const reopen = await screen.findByRole('dialog', { name: 'Reopen work' });
    expect((within(reopen).getByRole('button', { name: 'Reopen work' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(reopen).getByLabelText('Reason'), { target: { value: 'Another review pass' } });
    fireEvent.click(within(reopen).getByRole('button', { name: 'Reopen work' }));
    await waitFor(() => expect(apiCalls(server, 'POST', `/v1/work-items/${TASK_ID}/transition`)).toHaveLength(3));
    expect(apiCalls(server, 'POST', `/v1/work-items/${TASK_ID}/transition`)[2]!.body).toEqual({
      expectedVersion: 4,
      category: 'in_review',
      reason: 'Another review pass',
    });
    expect(await within(aside).findByText('Status changed to In review.')).toBeTruthy();
    await waitFor(() => expectAbsent(screen.queryByRole('dialog', { name: 'Reopen work' })));
    expect(view.calls).toEqual([]);
  });

  it('keeps the local draft when a patch conflicts and retries with the latest version', async () => {
    const server = createMockServer();
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    const title = (await within(aside).findByLabelText('Title')) as HTMLTextAreaElement;
    fireEvent.change(title, { target: { value: 'Conflict draft' } });
    // Simulate a concurrent edit raising the server version to 2 so PATCH naturally returns 409.
    server.state.details.get(TASK_ID)!.version = 2;
    fireEvent.click(within(aside).getByRole('button', { name: 'Save changes' }));
    expect(await within(aside).findByRole('alert')).toBeTruthy();
    expect(within(aside).getByRole('alert').textContent).toContain('Latest values were loaded');
    expect((within(aside).getByLabelText('Title') as HTMLTextAreaElement).value).toBe('Conflict draft');
    expect(server.state.details.get(TASK_ID)?.title).toBe('Review onboarding copy');

    fireEvent.click(within(aside).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(apiCalls(server, 'PATCH', `/v1/work-items/${TASK_ID}`)).toHaveLength(2));
    expect(apiCalls(server, 'PATCH', `/v1/work-items/${TASK_ID}`)[1]!.body).toEqual({
      expectedVersion: 2,
      changes: { title: 'Conflict draft' },
    });
    expect(await within(aside).findByText('Changes saved.')).toBeTruthy();
    expect(server.state.details.get(TASK_ID)?.title).toBe('Conflict draft');
    expect(server.state.details.get(TASK_ID)?.version).toBe(3);
  });

  it('hides detail content on a refused read and returns to the list', async () => {
    const server = createMockServer();
    const missing = renderServerItems(server, {
      props: { itemId: '0193b2c4-9999-7999-8999-999999999999' },
    });
    expect(await screen.findByText('This work item is not available.')).toBeTruthy();
    expectAbsent(screen.queryByLabelText('Title'));
    fireEvent.click(screen.getByRole('button', { name: 'Back to work' }));
    expect(missing.calls).toContain(null);
    missing.unmount();
    resetAllStores();

    const revoked = createMockServer();
    const view = renderServerItems(revoked, { props: { itemId: TASK_ID } });
    await screen.findByRole('complementary', { name: 'WRK-2 details' });
    await screen.findByDisplayValue('Review onboarding copy');
    revoked.setIntercept((req) =>
      req.method === 'GET' && req.pathname === `/v1/work-items/${TASK_ID}`
        ? revoked.apiError(404, 'not_found', 'Not found.')
        : null,
    );
    await act(async () => {
      await view.queryClient.invalidateQueries({ queryKey: ['work'] });
    });
    expect(await screen.findByText('This work item is not available.')).toBeTruthy();
    expectAbsent(screen.queryByDisplayValue('Review onboarding copy'));
  });

  it('limits a guest-owned item to allowed updates and comments', async () => {
    const server = createMockServer({ role: 'guest' });
    server.state.details.get(TASK_ID)!.assigneeId = GUEST_ID;
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    const title = (await within(aside).findByLabelText('Title')) as HTMLTextAreaElement;
    expectAbsent(screen.queryByRole('button', { name: 'New work' }));
    expect((within(aside).getByLabelText('Assignee') as HTMLSelectElement).disabled).toBe(true);
    expect((within(aside).getByLabelText('Team') as HTMLSelectElement).disabled).toBe(true);
    expect((within(aside).getByRole('button', { name: 'Save product links' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expectAbsent(within(aside).queryByRole('button', { name: 'Save watchers' }));
    expectAbsent(within(aside).queryByLabelText('Add blocker'));
    expectAbsent(within(aside).queryByRole('button', { name: 'Move work' }));
    expectAbsent(within(aside).queryByRole('button', { name: 'Add child' }));

    fireEvent.change(title, { target: { value: 'Guest follow-up' } });
    fireEvent.click(within(aside).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(apiCalls(server, 'PATCH', `/v1/work-items/${TASK_ID}`)).toHaveLength(1));
    expect(apiCalls(server, 'PATCH', `/v1/work-items/${TASK_ID}`)[0]!.body).toEqual({
      expectedVersion: 1,
      changes: { title: 'Guest follow-up' },
    });
    expect(await within(aside).findByText('Changes saved.')).toBeTruthy();

    const comment = within(aside).getByLabelText('Comment');
    fireEvent.change(comment, { target: { value: 'Guest note' } });
    fireEvent.click(within(aside).getByRole('button', { name: 'Post comment' }));
    await waitFor(() => expect(apiCalls(server, 'POST', `/v1/work-items/${TASK_ID}/comments`)).toHaveLength(1));
    expect(apiCalls(server, 'POST', `/v1/work-items/${TASK_ID}/comments`)[0]!.body).toEqual({ body: 'Guest note' });
    expect(await within(aside).findByText('Guest note')).toBeTruthy();
  });

  it('uses actor, epoch and organization scoped work keys and hides detail while a new scope loads', async () => {
    const server = createMockServer();
    let bump: (() => void) | null = null;
    function ScopeProbe() {
      const actions = useRuntimeActions();
      bump = () => actions.setActingUser('another-actor');
      return null;
    }
    let detailCalls = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.setIntercept(async (req) => {
      if (req.method === 'GET' && req.pathname === `/v1/work-items/${TASK_ID}`) {
        detailCalls += 1;
        if (detailCalls === 2) await gate;
      }
      return null;
    });
    const view = renderServerItems(server, {
      props: { itemId: TASK_ID },
      extra: <ScopeProbe />,
    });
    await screen.findByDisplayValue('Review onboarding copy');
    const keysBefore = view.queryClient.getQueryCache().getAll().map((query) => query.queryKey);
    expect(
      keysBefore.some(
        (key) => key[0] === 'work' && key[1] === 0 && key[2] === ORG_ID && key[3] === OWNER_ID,
      ),
    ).toBe(true);
    expect(detailCalls).toBe(1);

    act(() => bump!());
    expect(await screen.findByRole('status', { name: 'Loading work details' })).toBeTruthy();
    expectAbsent(screen.queryByDisplayValue('Review onboarding copy'));
    await act(async () => {
      release();
    });
    expect(await screen.findByDisplayValue('Review onboarding copy')).toBeTruthy();
    expect(detailCalls).toBeGreaterThanOrEqual(2);
    const keysAfter = view.queryClient.getQueryCache().getAll().map((query) => query.queryKey);
    expect(
      keysAfter.some(
        (key) => key[0] === 'work' && key[1] === 1 && key[2] === ORG_ID && key[3] === OWNER_ID,
      ),
    ).toBe(true);
  });

  it('assigns a fresh member from the People directory', async () => {
    const server = createMockServer();
    const user = userEvent.setup();
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    await user.selectOptions(within(aside).getByLabelText('Assignee'), MEMBER_ID);
    expect((within(aside).getByLabelText('Assignee') as HTMLSelectElement).value).toBe(MEMBER_ID);
  });

  it('names a hidden owning team only once the team list has arrived', async () => {
    const server = createMockServer();
    let sendTeams = () => {};
    const hold = new Promise<void>((resolve) => { sendTeams = resolve; });
    server.setIntercept(async (req) => {
      if (req.pathname !== '/v1/teams') return null;
      await hold;
      return Response.json({ data: [], nextCursor: null });
    });
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const team = (await screen.findByLabelText('Team')) as HTMLSelectElement;
    const shown = () => team.selectedOptions[0]?.textContent;
    expect(shown()).toBe('Loading team…');
    await act(async () => sendTeams());
    await waitFor(() => expect(shown()).toBe('Team not available'));
    expect(team.value).toBe(server.state.details.get(TASK_ID)!.teamId!);
  }, 20000);

  it('clears an existing assignee to Unassigned and supports one-click Assign to me', async () => {
    const server = createMockServer();
    const user = userEvent.setup();
    const initialAssignee = server.state.details.get(TASK_ID)!.assigneeId!;
    expect(initialAssignee).toBeTruthy();
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    const select = (await within(aside).findByLabelText('Assignee')) as HTMLSelectElement;
    expect(select.options[0]?.textContent).toBe('Unassigned');
    expect(select.value).toBe(initialAssignee);
    expectAbsent(within(aside).queryByRole('button', { name: 'Assign to me' }));

    // Clear existing assignee to Unassigned and save.
    await user.selectOptions(select, '');
    await user.click(within(aside).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(apiCalls(server, 'PATCH', `/v1/work-items/${TASK_ID}`)).toHaveLength(1));
    expect(apiCalls(server, 'PATCH', `/v1/work-items/${TASK_ID}`)[0]!.body).toEqual({
      expectedVersion: 1,
      changes: { assigneeId: null },
    });
    expect(server.state.details.get(TASK_ID)!.assigneeId).toBeNull();

    // One-click Assign to me re-assigns to the current user.
    const assignBtn = await within(aside).findByRole('button', { name: 'Assign to me' });
    fireEvent.click(assignBtn);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Assignee');
    await waitFor(() => expect(apiCalls(server, 'PATCH', `/v1/work-items/${TASK_ID}`)).toHaveLength(2));
    expect(apiCalls(server, 'PATCH', `/v1/work-items/${TASK_ID}`)[1]!.body).toEqual({
      expectedVersion: 2,
      changes: { assigneeId: OWNER_ID },
    });
    await waitFor(() => expect((within(aside).getByLabelText('Assignee') as HTMLSelectElement).value).toBe(OWNER_ID));
    expectAbsent(within(aside).queryByRole('button', { name: 'Assign to me' }));
  });

  it('renders reading Markdown, ignores link/checkbox clicks, preserves draft on 409 and isolates items', async () => {
    const server = createMockServer();
    server.state.details.get(TASK_ID)!.description =
      'Line one\nLine two\n\n- [ ] Check spec\n\n[Open docs](https://example.com/spec)';
    server.state.details.get(STANDALONE_ID)!.description = 'Second item body';

    const view = renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    expect(await within(aside).findByRole('link', { name: 'Open docs' })).toBeTruthy();

    // Clicking a link or checkbox in reading mode must not open the editor.
    fireEvent.click(within(aside).getByRole('link', { name: 'Open docs' }));
    expectAbsent(within(aside).queryByRole('textbox', { name: 'Description' }));
    fireEvent.click(within(aside).getByRole('checkbox', { name: 'Check spec' }));
    expectAbsent(within(aside).queryByRole('textbox', { name: 'Description' }));

    // Clicking Edit opens the lazy MarkdownEditor; Cancel returns to reading text and restores focus.
    fireEvent.click(within(aside).getByRole('button', { name: 'Edit' }));
    const editorBox = await within(aside).findByRole('textbox', { name: 'Description' });
    pasteInto(editorBox, { text: ' **extra**' });
    fireEvent.click(within(aside).getByRole('button', { name: 'Cancel' }));
    expectAbsent(within(aside).queryByRole('textbox', { name: 'Description' }));
    expect(document.activeElement).toBe(within(aside).getByRole('button', { name: 'Edit' }));

    // Conflict (409) on saving Description (real server version bump) keeps typed text and explains.
    fireEvent.click(within(aside).getByRole('button', { name: 'Edit' }));
    const editAgain = await within(aside).findByRole('textbox', { name: 'Description' });
    pasteInto(editAgain, { text: ' keep-me-409' });
    server.state.details.get(TASK_ID)!.version += 1;
    fireEvent.click(within(aside).getByRole('button', { name: 'Save changes' }));
    expect(await within(aside).findByRole('alert')).toBeTruthy();
    expect(within(aside).getByRole('textbox', { name: 'Description' }).textContent).toContain('keep-me-409');

    // Near 20,000-char limit shows remaining count; over limit blocks saving.
    pasteInto(within(aside).getByRole('textbox', { name: 'Description' }), { text: 'x'.repeat(18_500) });
    expect(await within(aside).findByText(/characters remaining/i)).toBeTruthy();
    pasteInto(within(aside).getByRole('textbox', { name: 'Description' }), { text: 'y'.repeat(2_000) });
    expect((within(aside).getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled).toBe(true);

    // Switching itemId in place (without unmounting) must not move text across items.
    act(() => view.openItem(STANDALONE_ID));
    const otherAside = await screen.findByRole('complementary', { name: 'WRK-4 details' });
    expect(await within(otherAside).findByText('Second item body')).toBeTruthy();
    expect(otherAside.textContent).not.toContain('keep-me-409');
    fireEvent.click(within(otherAside).getByRole('button', { name: 'Edit' }));
    const otherEditor = await within(otherAside).findByRole('textbox', { name: 'Description' });
    expect(otherEditor.textContent).not.toContain('keep-me-409');
  }, 20000);

  it('uploads and resolves item images, blocks save while uploading, and sends imageBlobIds on create', async () => {
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = undefined;
    const server = createMockServer({ maxUploadBytes: 1024 * 1024 });
    let releaseUpload!: () => void;
    const holdUpload = new Promise<void>((resolve) => {
      releaseUpload = resolve;
    });
    server.setIntercept(async (req) => {
      if (req.method === 'POST' && req.pathname === `/v1/work-items/${TASK_ID}/images`) {
        await holdUpload;
      }
      return null;
    });

    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    fireEvent.click(within(aside).getByRole('button', { name: 'Edit' }));
    const editorBox = await within(aside).findByRole('textbox', { name: 'Description' });

    // Refuses wrong type and oversized files with clear messages.
    pasteInto(editorBox, { files: [new File(['txt'], 'notes.txt', { type: 'text/plain' })] });
    expect((await within(aside).findByRole('alert')).textContent).toContain('not a JPEG, PNG, WebP, or GIF');
    const big = new File([new Uint8Array(2 * 1024 * 1024)], 'huge.png', { type: 'image/png' });
    pasteInto(editorBox, { files: [big] });
    expect((await within(aside).findByRole('alert')).textContent).toContain('larger than');

    // Valid upload blocks Save changes until finished, then registers via /work-items/{id}/images.
    const png = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' });
    pasteInto(editorBox, { files: [png] });
    await within(aside).findByText(/Uploading image/);
    expect((within(aside).getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled).toBe(true);

    releaseUpload();
    await waitFor(() => expect(apiCalls(server, 'POST', `/v1/work-items/${TASK_ID}/images`)).toHaveLength(1));
    await waitFor(() => expect((within(aside).getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(aside).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(apiCalls(server, 'PATCH', `/v1/work-items/${TASK_ID}`)).toHaveLength(1));
    await waitFor(() =>
      expect(
        server.requests.some(
          (req) => req.method === 'GET' && req.pathname.startsWith(`/v1/work-items/${TASK_ID}/images/`) && req.pathname.endsWith('/download'),
        ),
      ).toBe(true),
    );

    // Storage-full error shows a clear message on upload failure.
    server.setIntercept((req) =>
      req.method === 'POST' && req.pathname === `/v1/work-items/${TASK_ID}/images`
        ? server.apiError(
            409,
            'workspace_storage_limit_reached',
            'Your organization has reached its Workspace storage limit. Delete files or empty Trash to free space.',
          )
        : null,
    );
    fireEvent.click(within(aside).getByRole('button', { name: 'Edit' }));
    const edit2 = await within(aside).findByRole('textbox', { name: 'Description' });
    pasteInto(edit2, { files: [new File([new Uint8Array([137, 80, 78, 71])], 'full.png', { type: 'image/png' })] });
    expect(await within(aside).findByText(/Workspace storage limit/i)).toBeTruthy();

    // Create dialog uploads two blobs, removes one from the text, sends only the remaining blobId,
    // and cancels the removed blob only after create succeeds.
    server.setIntercept(null);
    fireEvent.click(within(aside).getByRole('button', { name: 'Close details' }));
    fireEvent.click(screen.getByRole('button', { name: 'New work' }));
    const dialog = await screen.findByRole('dialog', { name: 'New work' });
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'With picture' } });
    const createDesc = await within(dialog).findByRole('textbox', { name: 'Description' });
    const blobCountBefore = apiCalls(server, 'POST', '/v1/blobs').length;
    pasteInto(createDesc, { files: [new File([new Uint8Array([137, 80, 78, 71])], 'pic1.png', { type: 'image/png' })] });
    await waitFor(() => expect(within(dialog).getByAltText('pic1.png')).toBeTruthy());
    // Separate ProseMirror history groups (>500ms) so Undo removes only pic2.png and keeps pic1.png.
    await new Promise((resolve) => setTimeout(resolve, 550));
    pasteInto(createDesc, { files: [new File([new Uint8Array([137, 80, 78, 71])], 'pic2.png', { type: 'image/png' })] });
    await waitFor(() => expect(within(dialog).getByAltText('pic2.png')).toBeTruthy());
    expect(apiCalls(server, 'POST', '/v1/blobs').length).toBe(blobCountBefore + 2);
    createDesc.focus();
    fireEvent.keyDown(createDesc, { key: 'z', ctrlKey: true });
    await waitFor(() => expectAbsent(within(dialog).queryByAltText('pic2.png')));
    expect(within(dialog).getByAltText('pic1.png')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expect(apiCalls(server, 'POST', '/v1/work-items')).toHaveLength(1));
    const createBody = apiCalls(server, 'POST', '/v1/work-items')[0]!.body as { imageBlobIds?: string[]; description?: string };
    expect(createBody.imageBlobIds?.length).toBe(1);
    expect(createBody.description).toContain(`/v1/blobs/${createBody.imageBlobIds![0]}`);
    await waitFor(() =>
      expect(server.requests.some((req) => req.method === 'DELETE' && req.pathname.startsWith('/v1/blobs/'))).toBe(true),
    );
  }, 25000);
});
