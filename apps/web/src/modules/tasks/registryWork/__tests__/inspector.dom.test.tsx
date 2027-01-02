import { afterEach, describe, expect, it } from 'bun:test';
import React, { useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../../api/AccessProvider';
import { demoRuntime } from '../../../../api/demoRuntime';
import type { DemoNotifyDraft } from '../../../../api/demoRuntimeTypes';
import { RuntimeProvider, useRuntime } from '../../../../api/RuntimeProvider';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import type { WorkDestination, WorkSurface } from '../../workSurface';
import { expectAbsent } from '../../../../test/expectAbsent';
import { useWorkTeams } from '../../workTeams/useWorkTeams';
import { WorkInspector } from '../index';
import { setPeekMode, WorkPeekContext, type PeekMode } from '../../workDetail/workPeek';
import { pickDay, pickProperty, propertyName, propertyOptions, propertyValue } from './pickProperty';

type App = ReturnType<typeof useAchilles>;
type Control = { select?: (id: string | null) => void; peek?: (mode: PeekMode | null) => void; app?: App };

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

function InspectorHost({
  openCalls,
  control,
}: {
  openCalls: WorkDestination[];
  control: Control;
}) {
  const app = useAchilles();
  const teams = useWorkTeams();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mode, setMode] = useState<PeekMode | null>(null);
  control.select = setSelectedId;
  // Through the viewer's choice, as the ⋯ menu does, then into the panel's context.
  control.peek = (next) => {
    if (next) setPeekMode(next);
    setMode(next);
  };
  control.app = app;
  const surface: WorkSurface = {
    teams,
    items: app.tasks,
    projects: app.projects,
    open: (destination) => openCalls.push(destination),
    inContext: (task, key) =>
      key.startsWith('project:') ? task.projectId === key.slice(8) : false,
  };
  const item = selectedId ? app.tasks.find((task) => task.id === selectedId) : undefined;
  return item ? (
    <WorkPeekContext.Provider value={{ mode, back: 'My work' }}>
      <WorkInspector {...surface} item={item} onClose={() => setSelectedId(null)}>
        <button type="button">Linked doc slot</button>
      </WorkInspector>
    </WorkPeekContext.Provider>
  ) : null;
}

function mountInspector(options: { onNotify?: (draft: DemoNotifyDraft) => void } = {}) {
  const openCalls: WorkDestination[] = [];
  const control: Control = {};
  const Wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const base = useRuntime();
    if (!options.onNotify) return <>{children}</>;
    return (
      <RuntimeProvider
        runtime={{
          ...base,
          notifyDemo: (draft) => {
            options.onNotify?.(draft);
            base.notifyDemo?.(draft);
          },
        }}
      >
        {children}
      </RuntimeProvider>
    );
  };
  render(
    <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={['contacts']}>
      <Wrapper>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <InspectorHost openCalls={openCalls} control={control} />
        </AchillesProvider>
      </Wrapper>
    </AccessProvider>,
  );
  return { openCalls, control, app: () => control.app! };
}

const ready = async (app: () => App) => {
  await waitFor(() => expect(app().tasks.length).toBeGreaterThan(0), { timeout: 4000 });
};

// The demo session is shared by every file in the process: a test that acts as a guest must hand it back.
afterEach(() => demoRuntime!.fetch.reset());

describe('Work inspector', () => {
  it('edits identity, details, watchers, recurrence, checklist promotion, comments and child work', async () => {
    const { app, control, openCalls } = mountInspector();
    await ready(app);
    let id = '';
    act(() => {
      id = app().addTask({
        title: 'Personal routine',
        projectId: undefined,
        assigneeId: app().currentUser.id,
        startDate: '2026-12-01',
        dueDate: '2026-12-10',
      });
    });
    await waitFor(() => expect(app().tasks.some((task) => task.id === id)).toBe(true));
    act(() => control.select?.(id));
    const aside = await screen.findByRole('complementary');
    expect(within(aside).getByRole('button', { name: 'Linked doc slot' })).toBeTruthy();
    // The slot replaces the inspector's own resource and product blocks, so neither shows twice.
    expectAbsent(within(aside).queryByText('No linked resources.'));
    expectAbsent(within(aside).queryByText('No product linked'));

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Updated routine' } });
    await waitFor(() => expect(app().tasks.find((task) => task.id === id)?.title).toBe('Updated routine'));
    fireEvent.click(within(aside).getByRole('button', { name: 'Edit' }));
    const descEditor = await within(aside).findByRole('textbox', { name: 'Description' });
    pasteInto(descEditor, { text: 'Keep the streak' });
    fireEvent.click(within(aside).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(app().tasks.find((task) => task.id === id)?.notes).toBe('Keep the streak'));
    fireEvent.click(within(aside).getByRole('button', { name: 'Add criteria' }));
    fireEvent.change(await screen.findByLabelText('Acceptance criteria'), { target: { value: 'Done every week' } });
    await pickProperty(aside, 'Priority', 'High');
    await waitFor(() => expect(app().tasks.find((task) => task.id === id)?.priority).toBe('high'));
    await pickDay(aside, 'Due date', '2026-11-30');
    expect(screen.getByRole('alert').textContent).toMatch(/Start date must be on or before/i);
    expect(app().tasks.find((task) => task.id === id)?.dueDate).toBe('2026-12-10');
    await pickDay(aside, 'Due date', '2026-12-12');
    await waitFor(() => expect(app().tasks.find((task) => task.id === id)?.dueDate).toBe('2026-12-12'));

    const watcher = app().users.find((user) => user.id !== app().currentUser.id)!;
    const user = userEvent.setup();
    await user.click(within(aside).getByRole('button', { name: /watchers/ }));
    await user.click(within(await screen.findByRole('listbox', { name: 'Watchers' })).getByRole('option', { name: watcher.name }));
    await waitFor(() => expect(app().tasks.find((task) => task.id === id)?.watcherIds).toContain(watcher.id));
    expect(within(within(aside).getByRole('list', { name: 'Watchers' })).getByTitle(watcher.name)).toBeTruthy();
    const stepInput = screen.getByLabelText('Add step');
    fireEvent.change(stepInput, { target: { value: 'Promote this step' } });
    fireEvent.submit(stepInput.closest('form')!);
    await waitFor(() => expect(app().tasks.find((task) => task.id === id)?.subtasks?.length).toBe(1));
    fireEvent.click(screen.getByRole('button', { name: 'Promote' }));
    await waitFor(() => expect(app().tasks.find((task) => task.id === id)?.subtasks?.[0]?.promotedId).toBeTruthy());
    const promoted = app().tasks.find((task) => task.id === id)!.subtasks![0]!;
    const child = app().tasks.find((task) => task.id === promoted.promotedId)!;
    expect(child.parentId).toBe(id);
    expect(child.key).not.toBe(app().tasks.find((task) => task.id === id)?.key);
    expect(child.key?.startsWith('WRK-')).toBe(true);

    const commentBox = screen.getByLabelText('Comment');
    fireEvent.change(commentBox, { target: { value: 'First comment' } });
    fireEvent.submit(commentBox.closest('form')!);
    await waitFor(() => expect(app().tasks.find((task) => task.id === id)?.comments?.length).toBe(1));
    await waitFor(() => expect((screen.getByLabelText('Comment') as HTMLTextAreaElement).value).toBe(''));
    expect(screen.getByRole('button', { name: 'Promoted' })).toBeTruthy();

    // The promoted step is child work now, so Parent & children shows without the Add row.
    expectAbsent(screen.queryByRole('button', { name: 'Add child work' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add child' }));
    let dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Child bug' } });
    fireEvent.change(within(dialog).getByLabelText('Type'), { target: { value: 'Bug' } });
    expect((within(dialog).getByLabelText('Parent') as HTMLSelectElement).value).toBe(id);
    fireEvent.change(within(dialog).getByLabelText('Environment'), { target: { value: 'Web · prod' } });
    fireEvent.change(within(dialog).getByLabelText('Severity'), { target: { value: 'Critical' } });
    fireEvent.change(within(dialog).getByLabelText('Due date'), { target: { value: '2026-12-01' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expect(app().tasks.some((task) => task.title === 'Child bug')).toBe(true));
    const bug = app().tasks.find((task) => task.title === 'Child bug')!;
    expect(bug.issueType).toBe('bug');
    expect(bug.parentId).toBe(id);
    expect(bug.environment).toBe('Web · prod');
    expect(bug.customFields?.severity).toBe('Critical');
    expect(openCalls.some((call) => call.kind === 'item' && call.id === bug.id)).toBe(true);
    void dialog;

    let repeatId = '';
    act(() => {
      repeatId = app().addTask({
        title: 'Weekly standalone',
        projectId: undefined,
        assigneeId: app().currentUser.id,
        dueDate: '2026-12-10',
        startDate: '2026-12-01',
      });
    });
    await waitFor(() => expect(app().tasks.some((task) => task.id === repeatId)).toBe(true));
    act(() => control.select?.(repeatId));
    await pickProperty(document, 'Repeat after completion', 'Weekly');
    await waitFor(() => expect(app().tasks.find((task) => task.id === repeatId)?.repeat).toBe('weekly'));
    await pickProperty(document, 'Status', 'Done');
    await waitFor(() => expect(app().tasks.find((task) => task.id === repeatId)?.status).toBe('done'));
    await waitFor(() => expect(app().tasks.filter((task) => task.previousOccurrenceId === repeatId).length).toBe(1));
    await pickProperty(document, 'Status', 'In review');
    await waitFor(() => expect(app().tasks.find((task) => task.id === repeatId)?.status).toBe('in_review'));
    await pickProperty(document, 'Status', 'Done');
    await waitFor(() => expect(app().tasks.find((task) => task.id === repeatId)?.status).toBe('done'));
    expect(app().tasks.filter((task) => task.previousOccurrenceId === repeatId).length).toBe(1);
  }, 25000);

  it('keeps a half-written description when the peek switches between side and center', async () => {
    const { app, control } = mountInspector();
    await ready(app);
    let id = '';
    act(() => {
      id = app().addTask({ title: 'Peek draft', projectId: undefined, assigneeId: app().currentUser.id });
    });
    await waitFor(() => expect(app().tasks.some((task) => task.id === id)).toBe(true));
    act(() => control.peek?.('side'));
    act(() => control.select?.(id));
    const aside = await screen.findByRole('complementary');
    fireEvent.click(within(aside).getByRole('button', { name: 'Edit' }));
    pasteInto(await within(aside).findByRole('textbox', { name: 'Description' }), { text: 'Half a thought' });
    await waitFor(() => expect(within(aside).getByRole('textbox', { name: 'Description' }).textContent).toContain('Half a thought'));

    act(() => control.peek?.('center'));
    const dialog = await screen.findByRole('dialog');
    expect((await within(dialog).findByRole('textbox', { name: 'Description' })).textContent).toContain('Half a thought');

    act(() => control.peek?.('side'));
    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    const back = await screen.findByRole('complementary');
    expect((await within(back).findByRole('textbox', { name: 'Description' })).textContent).toContain('Half a thought');
    // Nothing was saved on the way.
    expect(app().tasks.find((task) => task.id === id)?.notes ?? '').toBe('');
  });

  it('offers only cycle-safe same-project parents and blocks guarded status moves', async () => {
    const { app, control } = mountInspector();
    await ready(app);
    let rootId = '';
    let childId = '';
    let grandId = '';
    let otherId = '';
    const addAndWait = async (input: Parameters<App['addTask']>[0]) => {
      let newId = '';
      act(() => {
        newId = app().addTask(input);
      });
      await waitFor(() => expect(newId && app().tasks.some((task) => task.id === newId)).toBe(true));
      return newId;
    };
    rootId = await addAndWait({ title: 'Root work', projectId: undefined });
    childId = await addAndWait({ title: 'Child work', projectId: undefined, parentId: rootId });
    grandId = await addAndWait({ title: 'Grand work', projectId: undefined, parentId: childId });
    otherId = await addAndWait({ title: 'Prerequisite work', projectId: undefined });
    const prereq = app().tasks.find((task) => task.id === otherId)!;
    act(() => {
      app().updateTask(childId, { blockedByKey: prereq.key });
    });
    await waitFor(() => expect(app().tasks.find((task) => task.id === childId)?.blockedByKey).toBe(prereq.key));
    act(() => control.select?.(childId));
    await screen.findByRole('combobox', { name: propertyName('Parent') });
    const options = await propertyOptions(document, 'Parent');
    const grand = app().tasks.find((task) => task.id === grandId)!;
    expect(options.some((text) => text.includes('Root work'))).toBe(true);
    expect(options.some((text) => text.includes('Child work') && !text.includes('Root work') && text !== 'No parent')).toBe(false);
    expect(options.some((text) => text.includes(grand.title))).toBe(false);
    expect((await propertyOptions(document, 'Blocker')).some((text) => text.includes('Prerequisite work'))).toBe(true);
    await pickProperty(document, 'Status', 'In progress');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/Resolve the prerequisite/i));
    expect(app().tasks.find((task) => task.id === childId)?.status).toBe('todo');
    const lockedParent = app().tasks.find((task) => task.id === rootId)!;
    expect(lockedParent.parentId).toBeUndefined();
  }, 20000);

  it('is fully read-only in an archived project and reflects guard reasons', async () => {
    const { app, control } = mountInspector();
    await ready(app);
    const project = app().projects.find((row) => row.status !== 'archived')!;
    let id = '';
    act(() => {
      id = app().addTask({
        title: 'Archived task',
        projectId: project.id,
        assigneeId: app().currentUser.id,
        issueType: 'bug',
      });
    });
    await waitFor(() => expect(app().tasks.some((task) => task.id === id)).toBe(true));
    act(() => app().updateProject(project.id, { status: 'archived' }));
    await waitFor(() => expect(app().projects.find((row) => row.id === project.id)?.status).toBe('archived'));
    act(() => control.select?.(id));
    expect(await screen.findByText('Read-only · Archived project')).toBeTruthy();
    expect((screen.getByLabelText('Title') as HTMLTextAreaElement).disabled).toBe(true);
    expect((screen.getByRole('combobox', { name: propertyName('Status') }) as HTMLButtonElement).disabled).toBe(true);
    expectAbsent(screen.queryByRole('button', { name: 'Edit' }));
    expectAbsent(screen.queryByRole('textbox', { name: 'Description' }));
    expect((screen.getByLabelText('Comment') as HTMLTextAreaElement).disabled).toBe(true);
    // Nothing can be added to read-only work, so its empty sections stay folded away.
    expectAbsent(screen.queryByRole('group', { name: 'Add to this work' }));
    expectAbsent(screen.queryByRole('button', { name: 'Add child' }));
    expect(screen.queryByLabelText('Add step')).toBeTruthy();
    expect((screen.getByLabelText('Add step') as HTMLInputElement).disabled).toBe(true);
  }, 20000);

  it('offers Unassigned as first assignee option and supports one-click Assign to me', async () => {
    const { app, control } = mountInspector();
    await ready(app);
    let id = '';
    act(() => {
      id = app().addTask({
        title: 'Unassigned inspector item',
        projectId: undefined,
        assigneeId: null,
      });
    });
    await waitFor(() => expect(app().tasks.some((task) => task.id === id)).toBe(true));
    act(() => control.select?.(id));
    await screen.findByRole('combobox', { name: propertyName('Assignee') });
    expect((await propertyOptions(document, 'Assignee'))[0]).toBe('Unassigned');
    expect(propertyValue(document, 'Assignee')).toBe('Unassigned');
    // Start with the focus elsewhere, so the check proves the button moved it to the field.
    const assignToMe = screen.getByRole('button', { name: 'Assign to me' });
    assignToMe.focus();
    expect(document.activeElement === assignToMe).toBe(true);
    fireEvent.click(assignToMe);
    await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toMatch(propertyName('Assignee')));
    await waitFor(() => expect(app().tasks.find((task) => task.id === id)?.assigneeId).toBe(app().currentUser.id));
    await pickProperty(document, 'Assignee', 'Unassigned');
    await waitFor(() => expect(app().tasks.find((task) => task.id === id)?.assigneeId).toBeNull());
  }, 20000);

  it('supports demo Markdown descriptions, blob-store images, @mentions and demoNotify bridge', async () => {
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = undefined;
    const notifications: DemoNotifyDraft[] = [];
    const { app, control } = mountInspector({ onNotify: (draft) => notifications.push(draft) });
    await ready(app);
    const project = app().projects.find((p) => p.status !== 'archived' && p.visibility === 'company')!;
    const coworker = app().users.find((u) => u.id !== app().currentUser.id && u.orgRole !== 'guest')!;

    let id1 = '';
    let id2 = '';
    act(() => {
      id1 = app().addTask({
        title: 'Demo markdown task',
        projectId: project.id,
        assigneeId: app().currentUser.id,
        notes: 'Plain line 1\nPlain line 2\n\n- [ ] Verify link\n\n[Read guide](https://example.com)',
      });
      id2 = app().addTask({
        title: 'Second demo task',
        projectId: project.id,
        assigneeId: app().currentUser.id,
        notes: 'Item two notes',
      });
    });
    await waitFor(() => expect(app().tasks.some((t) => t.id === id1)).toBe(true));
    act(() => control.select?.(id1));
    const aside = await screen.findByRole('complementary');

    // Links and checkboxes in reading text must stay usable and must not open the editor.
    fireEvent.click(within(aside).getByRole('link', { name: 'Read guide' }));
    expectAbsent(within(aside).queryByRole('textbox', { name: 'Description' }));
    fireEvent.click(within(aside).getByRole('checkbox', { name: 'Verify link' }));
    expectAbsent(within(aside).queryByRole('textbox', { name: 'Description' }));

    // Edit -> paste image via demo blob store -> Save writes /v1/blobs/<uuid> (never a data: URL).
    fireEvent.click(within(aside).getByRole('button', { name: 'Edit' }));
    const editor = await within(aside).findByRole('textbox', { name: 'Description' });
    pasteInto(editor, { files: [new File([new Uint8Array([137, 80, 78, 71])], 'demo.png', { type: 'image/png' })] });
    await waitFor(() => expect(within(aside).getByAltText('demo.png')).toBeTruthy());
    fireEvent.click(within(aside).getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      const saved = app().tasks.find((t) => t.id === id1)?.notes ?? '';
      expect(saved).toMatch(/\/v1\/blobs\/[0-9a-f-]{36}/i);
      expect(saved).not.toContain('data:');
    });
    expect(document.activeElement).toBe(within(aside).getByRole('button', { name: 'Edit' }));

    // Switching items resets editor and never leaks unsaved text to the next item.
    fireEvent.click(within(aside).getByRole('button', { name: 'Edit' }));
    const editor2 = await within(aside).findByRole('textbox', { name: 'Description' });
    pasteInto(editor2, { text: ' unsaved-leak-test' });
    act(() => control.select?.(id2));
    expect(await within(aside).findByText('Item two notes')).toBeTruthy();
    expect(aside.textContent).not.toContain('unsaved-leak-test');

    // Switch back to item 1, assign coworker -> triggers work_assigned; change status -> work_status.
    act(() => control.select?.(id1));
    await within(aside).findByRole('link', { name: 'Read guide' });
    await pickProperty(aside, 'Assignee', coworker.name);
    await waitFor(() =>
      expect(
        notifications.some(
          (n) => n.kind === 'work_assigned' && n.recipientId === coworker.id && n.target.type === 'work_item' && n.target.id === id1,
        ),
      ).toBe(true),
    );
    await pickProperty(aside, 'Status', 'In progress');
    await waitFor(() =>
      expect(
        notifications.some((n) => n.kind === 'work_status' && n.recipientId === coworker.id),
      ).toBe(true),
    );

    // Comment with @mention -> sends work_mention (not work_comment) to mentioned assignee, highlights in MarkdownView.
    const user = userEvent.setup();
    const commentBox = within(aside).getByLabelText('Comment') as HTMLTextAreaElement;
    const firstWord = coworker.name.split(' ')[0]!;
    await user.type(commentBox, `Ping @${firstWord}`);
    const listbox = await screen.findByRole('listbox', { name: 'People to mention' });
    expect(within(listbox).getByRole('option', { name: new RegExp(coworker.name) })).toBeTruthy();
    await user.keyboard('{Enter}');
    expect(commentBox.value).toContain(`@${coworker.name} `);
    notifications.length = 0;
    fireEvent.keyDown(commentBox, { key: 'Enter', ctrlKey: true });
    await waitFor(() => {
      const highlighted = aside.querySelector(`[data-mention="${coworker.id}"]`);
      expect(highlighted?.textContent).toBe(`@${coworker.name}`);
    });
    expect(notifications.filter((n) => n.recipientId === coworker.id).map((n) => n.kind)).toEqual([
      'work_mention',
    ]);
    expect(notifications.some((n) => n.recipientId === app().currentUser.id)).toBe(false);
  }, 25000);

  it('keeps raw commas and spaces while typing labels, parses on Enter/blur, deduplicates, and flushes on item switch', async () => {
    const { app, control } = mountInspector();
    await ready(app);
    let firstId = '';
    let secondId = '';
    act(() => {
      firstId = app().addTask({
        title: 'First labelled work',
        projectId: undefined,
        assigneeId: app().currentUser.id,
      });
      secondId = app().addTask({
        title: 'Second labelled work',
        projectId: undefined,
        assigneeId: app().currentUser.id,
        labels: ['existing'],
      });
    });
    await waitFor(() => expect(app().tasks.some((task) => task.id === secondId)).toBe(true));

    act(() => control.select?.(firstId));
    const labelsInput = (await screen.findByLabelText('Labels')) as HTMLInputElement;
    // Raw text with trailing comma and spaces is preserved while typing.
    fireEvent.change(labelsInput, { target: { value: 'release prep,  , beta , release prep, ' } });
    expect(labelsInput.value).toBe('release prep,  , beta , release prep, ');
    expect(app().tasks.find((task) => task.id === firstId)?.labels).toBeUndefined();

    // Pressing Enter parses, removes empties and duplicates, and saves.
    fireEvent.keyDown(labelsInput, { key: 'Enter' });
    await waitFor(() =>
      expect(app().tasks.find((task) => task.id === firstId)?.labels).toEqual(['release prep', 'beta']),
    );
    expect(labelsInput.value).toBe('release prep, beta');

    // Blur also parses and saves.
    fireEvent.change(labelsInput, { target: { value: 'ops,  ops, security ' } });
    expect(labelsInput.value).toBe('ops,  ops, security ');
    fireEvent.blur(labelsInput);
    await waitFor(() =>
      expect(app().tasks.find((task) => task.id === firstId)?.labels).toEqual(['ops', 'security']),
    );

    // Switching items without blurring flushes the typed label to the first item without carrying text to the second.
    fireEvent.change(labelsInput, { target: { value: 'ops, launch ready ' } });
    act(() => control.select?.(secondId));
    await waitFor(() =>
      expect(app().tasks.find((task) => task.id === firstId)?.labels).toEqual(['ops', 'launch ready']),
    );
    const secondLabels = (await screen.findByLabelText('Labels')) as HTMLInputElement;
    expect(secondLabels.value).toBe('existing');
    expect(app().tasks.find((task) => task.id === secondId)?.labels).toEqual(['existing']);
  }, 20000);

  it('shows a neutral label when a guest views an item whose owning team is not listed', async () => {
    const { app, control } = mountInspector();
    await ready(app);
    const guest = app().users.find((user) => user.orgRole === 'guest')!;
    const hiddenTeam = app().teams.find(
      (team) => !team.memberIds.includes(guest.id) && team.leadId !== guest.id,
    )!;
    let id = '';
    act(() => {
      id = app().addTask({
        title: 'Guest team task',
        projectId: undefined,
        teamId: hiddenTeam.id,
        assigneeId: guest.id,
      });
    });
    await waitFor(() => expect(app().tasks.some((task) => task.id === id)).toBe(true));
    act(() => app().switchCurrentUser(guest.id));
    await waitFor(() => expect(app().currentUser.id).toBe(guest.id));
    act(() => control.select?.(id));
    await screen.findByRole('combobox', { name: propertyName('Owning team') });
    expect(propertyValue(document, 'Owning team')).toBe('Team not available');
    expect(await propertyOptions(document, 'Owning team')).not.toContain(hiddenTeam.name);
  }, 20000);
  it('says in words why Repeat is off for work without a due date', async () => {
    const { app, control } = mountInspector();
    await ready(app);
    let id = '';
    act(() => {
      id = app().addTask({ title: 'No due date item', projectId: undefined, assigneeId: app().currentUser.id });
    });
    await waitFor(() => expect(app().tasks.some((task) => task.id === id)).toBe(true));
    act(() => app().updateTask(id, { dueDate: undefined }));
    await waitFor(() => expect(app().tasks.find((task) => task.id === id)?.dueDate).toBeUndefined());
    act(() => control.select?.(id));
    const repeat = await screen.findByRole('combobox', { name: propertyName('Repeat after completion') });
    expect((repeat as HTMLButtonElement).disabled).toBe(true);
    expect(repeat.parentElement?.textContent).toContain('Needs a due date');
    act(() => app().updateTask(id, { dueDate: '2026-12-10' }));
    await waitFor(() => expect((screen.getByRole('combobox', { name: propertyName('Repeat after completion') }) as HTMLButtonElement).disabled).toBe(false));
    expectAbsent(screen.queryByText('Needs a due date'));
  }, 20000);

  it('keeps Parent in view for child work and focuses what the add buttons name', async () => {
    const { app, control } = mountInspector();
    await ready(app);
    let rootId = '';
    let childId = '';
    act(() => {
      rootId = app().addTask({ title: 'Parent root', projectId: undefined, assigneeId: app().currentUser.id });
    });
    await waitFor(() => expect(app().tasks.some((task) => task.id === rootId)).toBe(true));
    act(() => {
      childId = app().addTask({ title: 'Lone child', projectId: undefined, parentId: rootId, assigneeId: app().currentUser.id });
    });
    await waitFor(() => expect(app().tasks.some((task) => task.id === childId)).toBe(true));

    // A parent and no children: Parent shows at once, and the add row offers neither.
    act(() => control.select?.(childId));
    await screen.findByRole('combobox', { name: propertyName('Parent') });
    expectAbsent(screen.queryByRole('button', { name: 'Add parent' }));
    expectAbsent(screen.queryByRole('button', { name: 'Add child work' }));

    // No parent: "+ Parent" opens the section on the Parent field, "+ Child work" on Add child.
    let loneId = '';
    act(() => {
      loneId = app().addTask({ title: 'No family', projectId: undefined, assigneeId: app().currentUser.id });
    });
    await waitFor(() => expect(app().tasks.some((task) => task.id === loneId)).toBe(true));
    act(() => control.select?.(loneId));
    await waitFor(() => expectAbsent(screen.queryByRole('combobox', { name: propertyName('Parent') })));
    fireEvent.click(screen.getByRole('button', { name: 'Add parent' }));
    await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toMatch(propertyName('Parent')));
    expectAbsent(screen.queryByRole('button', { name: 'Add child work' }));

    act(() => control.select?.(rootId));
    act(() => control.select?.(loneId));
    fireEvent.click(await screen.findByRole('button', { name: 'Add child work' }));
    await waitFor(() => expect(document.activeElement?.textContent?.trim()).toBe('Add child'));
  }, 20000);

  it('lands a new comment last in the feed and names each person once', async () => {
    const { app, control } = mountInspector();
    await ready(app);
    const me = app().currentUser;
    let id = '';
    act(() => {
      id = app().addTask({ title: 'Feed order item', projectId: undefined, assigneeId: me.id });
    });
    await waitFor(() => expect(app().tasks.some((task) => task.id === id)).toBe(true));
    act(() =>
      app().updateTask(id, {
        activityLog: [{ id: 'a-reported', actorId: me.id, text: `Reported by ${me.name}`, timestamp: 'Yesterday 09:00' }],
        // Demo comments can be later in the day than the real clock.
        comments: [
          { id: 'c-late', authorId: me.id, content: 'Late demo comment', timestamp: 'Today 23:58' },
          { id: 'c-later', authorId: me.id, content: 'Latest demo comment', timestamp: 'Today 23:59' },
        ],
      }),
    );
    act(() => control.select?.(id));
    const box = await screen.findByLabelText('Comment');
    fireEvent.change(box, { target: { value: 'Posted just now' } });
    fireEvent.submit(box.closest('form')!);
    await waitFor(() => expect(app().tasks.find((task) => task.id === id)?.comments?.length).toBe(3));
    const feed = await screen.findByRole('list', { name: 'Activity' });
    const rows = within(feed).getAllByRole('listitem');
    expect(rows.at(-1)?.textContent).toContain('Posted just now');
    expect(rows[0].textContent).toContain(`Reported by ${me.name}`);
    expect(rows[0].textContent?.split(me.name).length).toBe(2);
  }, 20000);

  it('shows status once with its next step and reopens finished work', async () => {
    const { app, control } = mountInspector();
    await ready(app);
    let id = '';
    act(() => {
      id = app().addTask({ title: 'Next step item', projectId: undefined, status: 'todo', assigneeId: app().currentUser.id });
    });
    await waitFor(() => expect(app().tasks.some((task) => task.id === id)).toBe(true));
    act(() => control.select?.(id));
    const aside = await screen.findByRole('complementary');
    expect(propertyValue(aside, 'Status')).toBe('To do');
    expectAbsent(within(aside).queryByText('Workflow'));
    const watch = within(aside).getByRole('button', { name: 'Watch' });
    expect(watch.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(watch);
    await waitFor(() => expect(app().tasks.find((task) => task.id === id)?.watcherIds).toContain(app().currentUser.id));
    expect(within(aside).getByRole('button', { name: 'Stop watching' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(within(aside).getByRole('list', { name: 'Watchers' })).getByTitle(app().currentUser.name)).toBeTruthy();
    fireEvent.click(within(aside).getByRole('button', { name: 'Move to In progress' }));
    await waitFor(() => expect(app().tasks.find((task) => task.id === id)?.status).toBe('in_progress'));
    fireEvent.click(within(aside).getByRole('button', { name: 'Move to In review' }));
    fireEvent.click(await within(aside).findByRole('button', { name: 'Move to Done' }));
    await waitFor(() => expect(app().tasks.find((task) => task.id === id)?.completed).toBe(true));
    fireEvent.click(await within(aside).findByRole('button', { name: 'Reopen' }));
    await waitFor(() => expect(app().tasks.find((task) => task.id === id)?.status).toBe('todo'));
    expect(app().tasks.find((task) => task.id === id)?.completed).toBe(false);
  }, 20000);
  it('splits a narrow panel into Details and Activity tabs, with properties first', async () => {
    const original = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function () {
      return { width: 480, height: 0, top: 0, left: 0, right: 480, bottom: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    };
    try {
      const { app, control } = mountInspector();
      await ready(app);
      let id = '';
      act(() => {
        id = app().addTask({ title: 'Narrow panel item', projectId: undefined, assigneeId: app().currentUser.id });
      });
      await waitFor(() => expect(app().tasks.some((task) => task.id === id)).toBe(true));
      act(() => control.select?.(id));
      const aside = await screen.findByRole('complementary');
      const tabs = await within(aside).findByRole('tablist', { name: 'Work details' });
      expect(within(tabs).getByRole('tab', { name: 'Details' }).getAttribute('aria-selected')).toBe('true');
      const assignee = within(aside).getByRole('combobox', { name: propertyName('Assignee') });
      const description = within(aside).getByRole('heading', { name: 'Description' });
      expect(Boolean(assignee.compareDocumentPosition(description) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
      expectAbsent(within(aside).queryByLabelText('Comment'));
      expectAbsent(within(aside).queryByRole('combobox', { name: propertyName('Repeat after completion') }));
      fireEvent.click(within(aside).getByRole('button', { name: 'More properties' }));
      expect(within(aside).getByRole('combobox', { name: propertyName('Repeat after completion') })).toBeTruthy();

      fireEvent.click(within(tabs).getByRole('tab', { name: /Activity/ }));
      expect(within(aside).getByLabelText('Comment')).toBeTruthy();
      expectAbsent(within(aside).queryByRole('combobox', { name: propertyName('Assignee') }));
    } finally {
      HTMLElement.prototype.getBoundingClientRect = original;
    }
  }, 20000);
});
