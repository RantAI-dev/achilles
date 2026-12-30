import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import React, { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { demoRuntime } from '../../../../api/demoRuntime';
import { clearPersistedWorkspace } from '../../../../data/persistence';
import { SEED_PROJECTS, SEED_TASKS, SEED_USERS } from '../../../../data/seedData';
import { useAchilles } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import { MeetingNotesPanel } from '../../../meetings/MeetingNotesPanel';
import { Providers } from '../../connectedWork/__tests__/harness';
import { WorkBacklinks } from '../../workCommands/WorkBacklinks';
import type { WorkBacklinkRow } from '../../workCommands/types';
import { WorkShell } from '../../workShell/WorkShell';
import { useWorkTeams } from '../../workTeams/useWorkTeams';
import type { WorkDestination, WorkSurface } from '../../workSurface';
import { AllWork, WorkInspector } from '../index';
import { InspectorActivity } from '../InspectorActivity';

type App = ReturnType<typeof useAchilles>;
let app: App;

function Probe() {
  app = useAchilles();
  return null;
}

const Q4L = SEED_PROJECTS.find((project) => project.key === 'Q4L')!;
const JORDAN = SEED_USERS[1];
const INSPECTOR_TASK = SEED_TASKS.find((task) => task.key === 'Q4L-201')!;

const ready = async () => {
  await waitFor(() => expect(app.tasks.length).toBeGreaterThan(0), { timeout: 4000 });
};

function mountAllWork() {
  function Host() {
    const current = useAchilles();
    app = current;
    const teams = useWorkTeams();
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const surface: WorkSurface = {
      teams,
      items: current.tasks,
      projects: current.projects,
      open: (destination: WorkDestination) => {
        if (destination.kind === 'item') setSelectedId(destination.id);
      },
      inContext: (task, key) => (key.startsWith('project:') ? task.projectId === key.slice(8) : false),
    };
    const selected = selectedId ? current.tasks.find((task) => task.id === selectedId) : undefined;
    return (
      <div>
        <AllWork {...surface} />
        {selected && <WorkInspector {...surface} item={selected} onClose={() => setSelectedId(null)} />}
      </div>
    );
  }
  return render(
    <Providers>
      <Host />
    </Providers>,
  );
}

beforeEach(() => {
  demoRuntime!.fetch.reset();
  resetAllStores();
  clearPersistedWorkspace();
  window.history.replaceState(null, '', '/tasks?view=all');
});

afterEach(cleanup);

describe('focus restoration after Work actions', () => {
  it('keeps focus on the moved card after a board status change', async () => {
    mountAllWork();
    await ready();
    let id = '';
    act(() => {
      id = app.addTask({
        title: 'Board focus item',
        projectId: Q4L.id,
        status: 'todo',
        assigneeId: app.currentUser.id,
      });
    });
    await waitFor(() => expect(app.tasks.some((task) => task.id === id)).toBe(true));
    const task = app.tasks.find((row) => row.id === id)!;

    fireEvent.click(screen.getByRole('button', { name: 'Board' }));
    const moveSelect = (await screen.findByLabelText(`Move ${task.key}`)) as HTMLSelectElement;
    moveSelect.focus();
    fireEvent.change(moveSelect, { target: { value: '1' } });

    await waitFor(() => {
      const moved = screen.getByLabelText(`Move ${task.key}`) as HTMLSelectElement;
      expect(moved.value).toBe('1');
      expect(document.activeElement === moved).toBe(true);
    });
  }, 20000);

  it('keeps focus off body after clicking a workflow status button', async () => {
    mountAllWork();
    await ready();
    let id = '';
    act(() => {
      id = app.addTask({
        title: 'Workflow focus item',
        projectId: undefined,
        status: 'todo',
        assigneeId: app.currentUser.id,
      });
    });
    await waitFor(() => expect(app.tasks.some((task) => task.id === id)).toBe(true));

    fireEvent.click(await screen.findByRole('button', { name: 'Workflow focus item' }));
    const aside = await screen.findByRole('complementary');
    const inProgress = within(aside).getByRole('button', { name: 'Set status to In progress' });
    inProgress.focus();
    fireEvent.click(inProgress);

    await waitFor(() => expect(app.tasks.find((task) => task.id === id)?.status).toBe('in_progress'));
    await waitFor(() => {
      const active = document.activeElement;
      expect(active !== document.body && active !== null).toBe(true);
      expect(aside.contains(active)).toBe(true);
      expect((active as HTMLButtonElement).disabled).toBe(false);
    });
  }, 20000);

  it('returns focus to the comment box after posting a comment', async () => {
    mountAllWork();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: INSPECTOR_TASK.title }));
    const aside = await screen.findByRole('complementary');
    const box = within(aside).getByLabelText('Comment') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'Checking focus' } });
    const post = within(aside).getByRole('button', { name: 'Post comment' });
    post.focus();
    fireEvent.click(post);

    await waitFor(() => expect(box.value).toBe(''));
    await waitFor(() => expect(document.activeElement === box).toBe(true));
  }, 20000);

  it('moves focus to the next link or section button when unlinking a source', async () => {
    const firstItem = { ...INSPECTOR_TASK, id: 'link-1', key: 'Q4L-1', title: 'First linked' };
    const secondItem = { ...INSPECTOR_TASK, id: 'link-2', key: 'Q4L-2', title: 'Second linked' };
    function BacklinksHost() {
      const [rows, setRows] = useState<WorkBacklinkRow[]>([
        { linkId: 'l-1', relation: 'link', canUnlink: true, item: firstItem },
        { linkId: 'l-2', relation: 'link', canUnlink: true, item: secondItem },
      ]);
      return (
        <div>
          <button type="button">Link existing work</button>
          <WorkBacklinks
            links={rows}
            onOpen={() => {}}
            onUnlink={(id) => setRows((prev) => prev.filter((row) => row.linkId !== id))}
            variant="list"
          />
        </div>
      );
    }
    render(<BacklinksHost />);

    const unlinkFirst = screen.getByRole('button', { name: 'Unlink Q4L-1' });
    unlinkFirst.focus();
    fireEvent.click(unlinkFirst);
    await waitFor(() => {
      const nextOpen = screen.getByRole('button', { name: 'Open Q4L-2 in Work' });
      expect(document.activeElement === nextOpen).toBe(true);
    });

    const unlinkSecond = screen.getByRole('button', { name: 'Unlink Q4L-2' });
    unlinkSecond.focus();
    fireEvent.click(unlinkSecond);
    await waitFor(() => {
      const sectionBtn = screen.getByRole('button', { name: 'Link existing work' });
      expect(document.activeElement === sectionBtn).toBe(true);
    });

    // Also verify with MeetingNotesPanel directly.
    cleanup();
    window.history.replaceState(null, '', '/meetings');
    function MeetingHost() {
      const current = useAchilles();
      app = current;
      return (
        <MeetingNotesPanel
          meetingId="mtg-unlink"
          meetingTitle="Unlink sync"
          isIdle={false}
          notes={{
            transcript: [],
            executiveSummary: 'Summary',
            keyDecisions: [],
            projectId: Q4L.id,
            actionItems: [{ id: 'act-u', title: 'Unlink action', assigneeId: JORDAN.id, dueDate: '2026-12-05' }],
          }}
          isGuest={false}
          getUserById={current.getUserById}
        />
      );
    }
    render(
      <Providers>
        <MeetingHost />
      </Providers>,
    );
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: 'Link existing work' }));
    const dialog = await screen.findByRole('dialog', { name: 'Link existing work' });
    fireEvent.click(within(dialog).getByRole('radio', { name: /Q4L-201/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Link work' }));
    const unlink = await screen.findByRole('button', { name: 'Unlink Q4L-201' });
    unlink.focus();
    fireEvent.click(unlink);
    await waitFor(() => {
      expect(document.activeElement === screen.getByRole('button', { name: 'Link existing work' })).toBe(true);
    });
  }, 20000);

  it('returns focus to the row that opened the inspector when closed with its close button', async () => {
    window.history.replaceState(null, '', '/tasks?view=all');
    render(
      <Providers>
        <Probe />
        <WorkShell />
      </Providers>,
    );
    await ready();
    const row = await screen.findByRole('button', { name: INSPECTOR_TASK.title });
    row.focus();
    fireEvent.click(row);
    const aside = await screen.findByRole('complementary', { name: `${INSPECTOR_TASK.key} details` });
    const closeBtn = within(aside).getByRole('button', { name: 'Close details' });
    closeBtn.focus();
    fireEvent.click(closeBtn);
    await waitFor(() => expect(screen.queryByRole('complementary') === null).toBe(true));
    await waitFor(() => expect(document.activeElement === row).toBe(true));
  }, 20000);

  it('restores opener focus on Escape in New work and moves focus into the inspector on create', async () => {
    mountAllWork();
    await ready();
    const newWork = screen.getByRole('button', { name: 'New work' });
    newWork.focus();
    fireEvent.click(newWork);
    const dialog = await screen.findByRole('dialog', { name: 'New work' });
    const title = within(dialog).getByLabelText('Title') as HTMLInputElement;
    await waitFor(() => expect(document.activeElement === title).toBe(true));
    fireEvent.keyDown(title, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New work' }) === null).toBe(true));
    await waitFor(() => expect(document.activeElement === newWork).toBe(true));

    newWork.focus();
    fireEvent.click(newWork);
    const dialog2 = await screen.findByRole('dialog', { name: 'New work' });
    fireEvent.change(within(dialog2).getByLabelText('Title'), { target: { value: 'Created focus item' } });
    fireEvent.click(within(dialog2).getByRole('button', { name: 'Create work' }));
    const aside = await screen.findByRole('complementary');
    await waitFor(() => {
      expect(aside.contains(document.activeElement) || document.activeElement === aside).toBe(true);
    });
  }, 20000);

  it('restores opener focus on Escape in New work type and Save view', async () => {
    mountAllWork();
    await ready();

    const newType = screen.getByRole('button', { name: 'New work type' });
    newType.focus();
    fireEvent.click(newType);
    const typeDialog = await screen.findByRole('dialog', { name: 'New work type' });
    const typeName = within(typeDialog).getByLabelText('Type name') as HTMLInputElement;
    await waitFor(() => expect(document.activeElement === typeName).toBe(true));
    fireEvent.keyDown(typeName, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New work type' }) === null).toBe(true));
    await waitFor(() => expect(document.activeElement === newType).toBe(true));

    const saveView = screen.getByRole('button', { name: 'Save view' });
    saveView.focus();
    fireEvent.click(saveView);
    const saveDialog = await screen.findByRole('dialog', { name: 'Save view' });
    const viewName = within(saveDialog).getByLabelText('View name') as HTMLInputElement;
    await waitFor(() => expect(document.activeElement === viewName).toBe(true));
    fireEvent.keyDown(viewName, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Save view' }) === null).toBe(true));
    await waitFor(() => expect(document.activeElement === saveView).toBe(true));
  }, 20000);

  it('returns focus to New work when the inspector of the created item closes', async () => {
    render(
      <Providers>
        <Probe />
        <WorkShell />
      </Providers>,
    );
    await ready();
    const newWork = await screen.findByRole('button', { name: 'New work' });
    newWork.focus();
    fireEvent.click(newWork);
    const dialog = await screen.findByRole('dialog', { name: 'New work' });
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Created and closed' } });
    const create = within(dialog).getByRole('button', { name: 'Create work' });
    create.focus();
    fireEvent.click(create);
    const aside = await screen.findByRole('complementary', { name: / details$/ });
    fireEvent.click(within(aside).getByRole('button', { name: 'Close details' }));
    await waitFor(() => expect(document.activeElement === newWork).toBe(true));
  }, 20000);
});

describe('focus the user has moved, or an action that was refused', () => {
  const linked = (id: string): WorkBacklinkRow => ({
    linkId: `l-${id}`, relation: 'link', canUnlink: true, item: { ...INSPECTOR_TASK, id, key: `Q4L-${id}` },
  });
  const blur = () => act(() => (document.activeElement as HTMLElement | null)?.blur());
  const onBody = () => document.activeElement === document.body;

  function mountBacklinks(onUnlink: () => Promise<string | null>) {
    let setRows!: (rows: WorkBacklinkRow[]) => void;
    function Host() {
      const [rows, set] = useState([linked('1'), linked('2'), linked('3')]);
      setRows = set;
      return (
        <div>
          <input aria-label="Another field" />
          <WorkBacklinks links={rows} onOpen={() => {}} onUnlink={onUnlink} />
        </div>
      );
    }
    render(<Host />);
    const unlink = screen.getByRole('button', { name: 'Unlink Q4L-1' });
    unlink.focus();
    fireEvent.click(unlink);
    return (rows: WorkBacklinkRow[]) => act(() => setRows(rows));
  }

  it('stays in the field the user went to while the unlink ran', async () => {
    const setRows = mountBacklinks(() => new Promise(() => {}));
    const field = screen.getByLabelText('Another field');
    field.focus();
    setRows([linked('2'), linked('3')]);
    expect(document.activeElement === field).toBe(true);
  });

  it('is not taken later when the unlink was refused', async () => {
    const setRows = mountBacklinks(async () => 'Not allowed.');
    await act(async () => {});
    blur();
    setRows([linked('2'), linked('3')]);
    expect(onBody()).toBe(true);
  });

  /** Work that cannot start yet, so every move of it is refused. */
  function addBlocked() {
    let prerequisiteId = '';
    let blockedId = '';
    act(() => {
      const common = { projectId: Q4L.id, assigneeId: app.currentUser.id };
      prerequisiteId = app.addTask({ title: 'Prerequisite', ...common });
      blockedId = app.addTask({ title: 'Blocked item', ...common });
    });
    const keyOf = (id: string) => app.tasks.find((task) => task.id === id)!.key;
    act(() => void app.updateTask(blockedId, { blockedByKey: keyOf(prerequisiteId) }));
    return { blockedId, key: keyOf(blockedId) };
  }
  const unblock = (id: string) => act(() => void app.updateTask(id, { blockedByKey: undefined }));

  it('is not taken later when a board move was refused', async () => {
    mountAllWork();
    await ready();
    const { blockedId, key } = addBlocked();
    fireEvent.click(screen.getByRole('button', { name: 'Board' }));
    // Twice: the second refusal says the same, so nothing renders after it.
    for (let i = 0; i < 2; i += 1) {
      fireEvent.change(await screen.findByLabelText(`Move ${key}`), { target: { value: '1' } });
      await screen.findByRole('alert');
    }
    blur();
    unblock(blockedId);
    expect(app.tasks.find((task) => task.id === blockedId)?.status).toBe('todo');
    expect(onBody()).toBe(true);
  }, 20000);

  it('is not taken later when a status button was refused', async () => {
    mountAllWork();
    await ready();
    const { blockedId } = addBlocked();
    fireEvent.click(await screen.findByRole('button', { name: 'Blocked item' }));
    const aside = await screen.findByRole('complementary');
    fireEvent.click(within(aside).getByRole('button', { name: 'Set status to In progress' }));
    await screen.findByRole('alert');
    blur();
    unblock(blockedId);
    act(() => void app.updateTask(blockedId, { status: 'in_progress' }));
    expect(app.tasks.find((task) => task.id === blockedId)?.status).toBe('in_progress');
    expect(onBody()).toBe(true);
  }, 20000);

  function mountActivity(accepted: boolean) {
    let arrive!: () => void;
    function Host() {
      const [count, setCount] = useState(0);
      arrive = () => setCount((n) => n + 1);
      const comments = Array.from({ length: count }, (_, index) => ({
        id: `c-${index}`, userId: JORDAN.id, content: `Comment ${index}`, timestamp: 'now',
      }));
      return (
        <div>
          <input aria-label="Another field" />
          <InspectorActivity
            item={{ ...INSPECTOR_TASK, id: `activity-${accepted}`, comments: comments as never }}
            getUser={() => JORDAN}
            readOnly={false}
            onComment={() => accepted}
          />
        </div>
      );
    }
    render(<Providers><Host /></Providers>);
    const box = screen.getByLabelText('Comment') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'A thought' } });
    fireEvent.click(screen.getByRole('button', { name: 'Post comment' }));
    const field = screen.getByLabelText('Another field');
    field.focus();
    act(() => arrive());
    return { box, field };
  }

  it('stays in the field the user went to while a comment was posted', () => {
    const { box, field } = mountActivity(true);
    expect(box.value).toBe('');
    expect(document.activeElement === field).toBe(true);
  });

  it('keeps a refused comment in the box when somebody else comments', () => {
    const { box, field } = mountActivity(false);
    expect(box.value).toBe('A thought');
    expect(document.activeElement === field).toBe(true);
  });
});
