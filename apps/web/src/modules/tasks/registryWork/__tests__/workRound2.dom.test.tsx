import { afterEach, describe, expect, it } from 'bun:test';
import React, { useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../../api/AccessProvider';
import type { DemoNotifyDraft } from '../../../../api/demoRuntimeTypes';
import { RuntimeProvider, useRuntime } from '../../../../api/RuntimeProvider';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import { expectAbsent } from '../../../../test/expectAbsent';
import type { WorkDestination, WorkSurface } from '../../workSurface';
import { useWorkTeams } from '../../workTeams/useWorkTeams';
import { MyWork } from '../../workShell/MyWork';
import { AllWork, WorkInspector } from '../index';
import { getManualRankOrder, moveManualRank } from '../manualRankStore';
import { CreateWorkDialog } from '../CreateWorkDialog';

type App = ReturnType<typeof useAchilles>;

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

function mountDemo(
  renderBody: (surface: WorkSurface, app: App) => React.ReactNode,
  options: { onNotify?: (draft: DemoNotifyDraft) => void } = {},
) {
  const control: { app?: App } = {};
  const openCalls: WorkDestination[] = [];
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
  const Body: React.FC = () => {
    const app = useAchilles();
    const teams = useWorkTeams();
    control.app = app;
    const surface: WorkSurface = {
      teams,
      items: app.tasks,
      projects: app.projects,
      open: (d) => openCalls.push(d),
      inContext: (task, key) => (key.startsWith('project:') ? task.projectId === key.slice(8) : false),
    };
    return <>{renderBody(surface, app)}</>;
  };
  render(
    <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={['contacts']}>
      <Wrapper>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <Body />
        </AchillesProvider>
      </Wrapper>
    </AccessProvider>,
  );
  return { app: () => control.app!, openCalls };
}

async function ready(app: () => App) {
  await waitFor(() => expect(app()?.tasks.length ?? 0).toBeGreaterThan(0), { timeout: 5000 });
}

describe('Demo Work round-2 review fixes', () => {
  it('enforces canEditTask for guests, skips Escape inside contenteditable, keeps per-item comment mentions and blocks double submit', async () => {
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = undefined;
    const notifications: DemoNotifyDraft[] = [];
    let selectId!: (id: string | null) => void;
    let closeCalls = 0;

    const Host: React.FC<{ surface: WorkSurface; app: App }> = ({ surface, app }) => {
      const [id, setId] = useState<string | null>(null);
      selectId = setId;
      const item = id ? app.tasks.find((t) => t.id === id) : undefined;
      return item ? (
        <WorkInspector
          {...surface}
          item={item}
          onClose={() => {
            closeCalls += 1;
            setId(null);
          }}
        />
      ) : null;
    };

    const { app } = mountDemo((surface, a) => <Host surface={surface} app={a} />, {
      onNotify: (d) => notifications.push(d),
    });
    await ready(app);

    const project = app().projects.find((p) => p.status !== 'archived' && p.visibility === 'company')!;
    const coworker = app().users.find((u) => u.id !== app().currentUser.id && u.orgRole !== 'guest')!;
    const guest = app().users.find((u) => u.orgRole === 'guest')!;

    let id1 = '';
    let id2 = '';
    act(() => {
      id1 = app().addTask({ title: 'Item One', projectId: project.id, assigneeId: app().currentUser.id });
      id2 = app().addTask({ title: 'Item Two', projectId: project.id, assigneeId: app().currentUser.id });
    });
    await waitFor(() => expect(app().tasks.some((t) => t.id === id1)).toBe(true));

    // Point 2: Escape inside contenteditable MarkdownEditor does not close WorkInspector.
    act(() => selectId(id1));
    const aside = await screen.findByRole('complementary');
    fireEvent.click(within(aside).getByRole('button', { name: 'Edit' }));
    const editor = await within(aside).findByRole('textbox', { name: 'Description' });
    editor.focus();
    fireEvent.keyDown(editor, { key: 'Escape' });
    expect(closeCalls).toBe(0);
    expect(screen.getByRole('complementary')).toBeTruthy();
    fireEvent.click(within(aside).getByRole('button', { name: 'Cancel' }));

    // Point 11: picked mentions stay with draft text across item switches; Point 7: repeat & double Ctrl+Enter post once.
    const user = userEvent.setup();
    const commentBox = within(aside).getByLabelText('Comment') as HTMLTextAreaElement;
    await user.type(commentBox, `Ping @${coworker.name.split(' ')[0]}`);
    await screen.findByRole('listbox', { name: 'People to mention' });
    await user.keyboard('{Enter}');
    expect(commentBox.value).toContain(`@${coworker.name} `);

    act(() => selectId(id2));
    expect((within(screen.getByRole('complementary')).getByLabelText('Comment') as HTMLTextAreaElement).value).toBe('');
    act(() => selectId(id1));
    const restoredBox = within(screen.getByRole('complementary')).getByLabelText('Comment') as HTMLTextAreaElement;
    expect(restoredBox.value).toContain(`@${coworker.name} `);

    notifications.length = 0;
    fireEvent.keyDown(restoredBox, { key: 'Enter', ctrlKey: true, repeat: true });
    expect(app().tasks.find((t) => t.id === id1)?.comments?.length ?? 0).toBe(0);

    fireEvent.keyDown(restoredBox, { key: 'Enter', ctrlKey: true });
    fireEvent.keyDown(restoredBox, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(app().tasks.find((t) => t.id === id1)?.comments?.length).toBe(1));
    expect(
      notifications.some((n) => n.kind === 'work_mention' && n.recipientId === coworker.id),
    ).toBe(true);

    // Point 6: typing "@..." then Ctrl+Enter clears value and closes the mention listbox.
    await user.type(restoredBox, `Hi @${coworker.name.split(' ')[0]}`);
    await screen.findByRole('listbox', { name: 'People to mention' });
    fireEvent.keyDown(restoredBox, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(app().tasks.find((t) => t.id === id1)?.comments?.length).toBe(2));
    await waitFor(() => expectAbsent(screen.queryByRole('listbox', { name: 'People to mention' })));

    // Point 1: Guest viewing another user's item sees read-only notice, no Edit button, disabled Comment box.
    act(() => app().switchCurrentUser(guest.id));
    await waitFor(() => expect(app().currentUser.id).toBe(guest.id));
    expect(await screen.findByText(/Read-only · You can view this work but cannot change it/i)).toBeTruthy();
    expectAbsent(within(screen.getByRole('complementary')).queryByRole('button', { name: 'Edit' }));
    expect((within(screen.getByRole('complementary')).getByLabelText('Comment') as HTMLTextAreaElement).disabled).toBe(true);
  }, 25000);

  it('sends one combined bulk-assign notification, includes key on create, and keeps dialog open on Escape in editor', async () => {
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = undefined;
    const notifications: DemoNotifyDraft[] = [];
    let setOpen!: (next: boolean) => void;

    const Host: React.FC<{ surface: WorkSurface }> = ({ surface }) => {
      const [open, set] = useState(false);
      setOpen = set;
      return (
        <>
          <AllWork {...surface} />
          <CreateWorkDialog open={open} onOpenChange={set} surface={surface} />
        </>
      );
    };

    const { app } = mountDemo((surface) => <Host surface={surface} />, {
      onNotify: (d) => notifications.push(d),
    });
    await ready(app);

    const project = app().projects.find((p) => p.status !== 'archived' && p.visibility === 'company')!;
    const coworker = app().users.find((u) => u.id !== app().currentUser.id && u.orgRole !== 'guest')!;

    // Point 2 & Point 18: demo CreateWorkDialog stays open on Escape in editor and includes item key in notification.
    act(() => setOpen(true));
    const dialog = await screen.findByRole('dialog', { name: 'New work' });
    const desc = await within(dialog).findByRole('textbox', { name: 'Description' });
    desc.focus();
    fireEvent.keyDown(desc, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'New work' })).toBeTruthy();

    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Keyed item' } });
    fireEvent.change(within(dialog).getByLabelText('Project'), { target: { value: project.id } });
    fireEvent.change(within(dialog).getByLabelText('Assignee'), { target: { value: coworker.id } });
    notifications.length = 0;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expectAbsent(screen.queryByRole('dialog', { name: 'New work' })));
    const createdNotif = notifications.find((n) => n.kind === 'work_assigned' && n.recipientId === coworker.id);
    expect(createdNotif).toBeTruthy();
    expect(createdNotif!.preview).toMatch(new RegExp(`^${project.key}-\\d+ Keyed item$`));

    // Point 5: bulk assign of 2 items sends ONE combined notification ("... and 1 more").
    let bulk1 = '';
    let bulk2 = '';
    act(() => {
      bulk1 = app().addTask({ title: 'Bulk alpha', projectId: project.id, assigneeId: app().currentUser.id });
      bulk2 = app().addTask({ title: 'Bulk beta', projectId: project.id, assigneeId: app().currentUser.id });
    });
    await waitFor(() => expect(app().tasks.some((t) => t.id === bulk2)).toBe(true));
    const search = screen.getByLabelText('Search work list');
    fireEvent.change(search, { target: { value: 'Bulk ' } });
    const t1 = app().tasks.find((t) => t.id === bulk1)!;
    const t2 = app().tasks.find((t) => t.id === bulk2)!;
    fireEvent.click(await screen.findByRole('checkbox', { name: `Select ${t1.key}` }));
    fireEvent.click(await screen.findByRole('checkbox', { name: `Select ${t2.key}` }));
    notifications.length = 0;
    fireEvent.click(screen.getByRole('button', { name: 'Bulk edit' }));
    const bulkDialog = screen.getByRole('dialog', { name: /Bulk edit/ });
    fireEvent.change(within(bulkDialog).getByLabelText('Assignee'), { target: { value: coworker.id } });
    fireEvent.click(within(bulkDialog).getByRole('button', { name: 'Apply changes' }));
    await waitFor(() => expect(app().tasks.find((t) => t.id === bulk1)?.assigneeId).toBe(coworker.id));
    const bulkNotifs = notifications.filter((n) => n.kind === 'work_assigned' && n.recipientId === coworker.id);
    expect(bulkNotifs).toHaveLength(1);
    expect(bulkNotifs[0]!.preview).toContain('and 1 more');
  }, 25000);

  it('counts uploaded images toward the create limit, not image addresses written as text', async () => {
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = undefined;
    const { app } = mountDemo((surface) => <CreateWorkDialog open onOpenChange={() => {}} surface={surface} />);
    await ready(app);
    const dialog = await screen.findByRole('dialog', { name: 'New work' });
    const editor = await within(dialog).findByRole('textbox', { name: 'Description' });
    const paths = Array.from(
      { length: 21 },
      (_, index) => `/v1/blobs/11111111-1111-4111-8111-${String(index).padStart(12, '0')}`,
    );
    pasteInto(editor, { text: ['```', ...paths, '```'].join('\n') });
    await waitFor(() => expect(editor.textContent).toContain(paths[20]!));
    expectAbsent(within(dialog).queryByText('Use at most 20 images.'));

    const png = (index: number) =>
      new File([new Uint8Array([137, 80, 78, 71, index])], `shot-${index}.png`, { type: 'image/png' });
    for (const [from, to] of [[0, 10], [10, 20], [20, 21]] as const) {
      expectAbsent(within(dialog).queryByText('Use at most 20 images.'));
      pasteInto(editor, { files: Array.from({ length: to - from }, (_, index) => png(from + index)) });
      await waitFor(() => expect(within(dialog).getAllByAltText(/^shot-/)).toHaveLength(to), { timeout: 5000 });
    }
    expect(await within(dialog).findByText('Use at most 20 images.')).toBeTruthy();
  }, 25000);

  it('does not send a Done notification when completing a blocked item in My work', async () => {
    const notifications: DemoNotifyDraft[] = [];
    const { app } = mountDemo((surface) => <MyWork {...surface} bucket="all" isPhone={false} />, {
      onNotify: (d) => notifications.push(d),
    });
    await ready(app);

    const project = app().projects.find((p) => p.status !== 'archived' && p.visibility === 'company')!;
    const coworker = app().users.find((u) => u.id !== app().currentUser.id && u.orgRole !== 'guest')!;
    let blockerId = '';
    let blockedId = '';
    act(() => {
      blockerId = app().addTask({
        title: 'Prerequisite blocker',
        projectId: project.id,
        assigneeId: coworker.id,
        status: 'todo',
      });
      blockedId = app().addTask({
        title: 'Blocked target item',
        projectId: project.id,
        assigneeId: app().currentUser.id,
        watcherIds: [coworker.id],
        status: 'todo',
      });
    });
    await waitFor(() => expect(app().tasks.some((t) => t.id === blockedId)).toBe(true));
    const blockerKey = app().tasks.find((t) => t.id === blockerId)!.key!;
    act(() => {
      app().updateTask(blockedId, { blockedByKey: blockerKey });
    });
    await waitFor(() => expect(app().tasks.find((t) => t.id === blockedId)?.blockedByKey).toBe(blockerKey));
    await waitFor(() => expect(screen.getByText('Blocked target item')).toBeTruthy());
    notifications.length = 0;

    // Clicking the complete toggle on the blocked row must be refused and emit zero notifications.
    const row = screen.getByText('Blocked target item').closest('tr')!;
    fireEvent.click(within(row).getByRole('checkbox', { name: 'Complete Blocked target item' }));
    expect(app().tasks.find((t) => t.id === blockedId)?.status).toBe('todo');
    expect(notifications.filter((n) => n.kind === 'work_status')).toHaveLength(0);
  }, 15000);

  it('tells the watchers when work is completed in the List view', async () => {
    const notifications: DemoNotifyDraft[] = [];
    const { app } = mountDemo((surface) => <MyWork {...surface} bucket="all" isPhone={false} />, {
      onNotify: (d) => notifications.push(d),
    });
    await ready(app);
    const project = app().projects.find((p) => p.status !== 'archived' && p.visibility === 'company')!;
    const coworker = app().users.find((u) => u.id !== app().currentUser.id && u.orgRole !== 'guest')!;
    let listed = '';
    act(() => {
      listed = app().addTask({ title: 'Listed work', projectId: project.id, assigneeId: app().currentUser.id, status: 'todo' });
    });
    act(() => {
      app().updateTask(listed, { watcherIds: [coworker.id] });
    });
    await waitFor(() => expect(app().tasks.find((t) => t.id === listed)?.watcherIds).toEqual([coworker.id]));
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Add a view' }));
    await user.click(await screen.findByRole('menuitem', { name: 'List' }));
    fireEvent.keyDown(await screen.findByRole('textbox', { name: 'View name' }), { key: 'Enter' });
    notifications.length = 0;
    await user.click(await screen.findByRole('checkbox', { name: /Listed work/ }));
    await waitFor(() => expect(notifications.some((n) => n.kind === 'work_status')).toBe(true), { timeout: 3000 });
  }, 15000);

  it('preserves uploaded demo images and comment mention highlights across persona switches, denies unreadable personas, and clears on demo reset', async () => {
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = undefined;
    let selectId!: (id: string | null) => void;
    const Host: React.FC<{ surface: WorkSurface; app: App }> = ({ surface, app }) => {
      const [id, setId] = useState<string | null>(null);
      selectId = setId;
      const item = id ? app.tasks.find((t) => t.id === id) : undefined;
      return item ? <WorkInspector {...surface} item={item} onClose={() => setId(null)} /> : null;
    };

    const { app } = mountDemo((surface, a) => <Host surface={surface} app={a} />);
    await ready(app);

    const project = app().projects.find((p) => p.status !== 'archived' && p.visibility === 'company')!;
    const coworker = app().users.find((u) => u.id !== app().currentUser.id && u.orgRole !== 'guest')!;
    const guest = app().users.find((u) => u.orgRole === 'guest')!;

    let id = '';
    act(() => {
      id = app().addTask({ title: 'Cross-persona item', projectId: project.id, assigneeId: app().currentUser.id });
    });
    await waitFor(() => expect(app().tasks.some((t) => t.id === id)).toBe(true));
    act(() => selectId(id));
    const aside = await screen.findByRole('complementary');

    // Upload image and save description.
    fireEvent.click(within(aside).getByRole('button', { name: 'Edit' }));
    const editor = await within(aside).findByRole('textbox', { name: 'Description' });
    pasteInto(editor, { files: [new File([new Uint8Array([137, 80, 78, 71])], 'shared.png', { type: 'image/png' })] });
    await waitFor(() => expect(within(aside).getByAltText('shared.png')).toBeTruthy());
    fireEvent.click(within(aside).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(app().tasks.find((t) => t.id === id)?.notes).toContain('/v1/blobs/'));

    // Post comment mentioning coworker (stored on TaskComment.mentionIds).
    const user = userEvent.setup();
    const commentBox = within(aside).getByLabelText('Comment') as HTMLTextAreaElement;
    await user.type(commentBox, `Look @${coworker.name.split(' ')[0]}`);
    await screen.findByRole('listbox', { name: 'People to mention' });
    await user.keyboard('{Enter}');
    fireEvent.keyDown(commentBox, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(app().tasks.find((t) => t.id === id)?.comments?.[0]?.mentionIds).toEqual([coworker.id]));

    // A comment that names the same image shows it too, and the manual order belongs to everybody.
    const blobSrc = app().tasks.find((t) => t.id === id)!.notes!.match(/\/v1\/blobs\/[0-9a-f-]+/)![0];
    fireEvent.change(commentBox, { target: { value: `![in a comment](${blobSrc})` } });
    fireEvent.keyDown(commentBox, { key: 'Enter', ctrlKey: true });
    expect((await within(aside).findByAltText('in a comment')).tagName).toBe('IMG');
    moveManualRank(app().tasks.map((t) => t.id), id, { beforeId: app().tasks.at(-1)!.id });
    const order = getManualRankOrder();

    // Switch persona to coworker (who CAN read the item): image AND mention highlight stay visible!
    act(() => app().switchCurrentUser(coworker.id));
    await waitFor(() => expect(app().currentUser.id).toBe(coworker.id));
    expect(await within(screen.getByRole('complementary')).findByAltText('shared.png')).toBeTruthy();
    expect((await within(screen.getByRole('complementary')).findByAltText('in a comment')).tagName).toBe('IMG');
    expect(getManualRankOrder()).toEqual(order);
    const mentionSpan = screen.getByRole('complementary').querySelector(`[data-mention="${coworker.id}"]`);
    expect(mentionSpan?.textContent).toBe(`@${coworker.name}`);

    // Switch persona to guest (who CANNOT read the company project): fallback refuses the image!
    act(() => app().switchCurrentUser(guest.id));
    await waitFor(() => expect(app().currentUser.id).toBe(guest.id));
    await waitFor(() => expectAbsent(within(screen.getByRole('complementary')).queryByAltText('shared.png')));

    // Demo reset clears the workspace blob cache.
    act(() => app().resetDemoData());
    await waitFor(() => expect(app().tasks.some((t) => t.id === id)).toBe(false));
  }, 25000);
});
