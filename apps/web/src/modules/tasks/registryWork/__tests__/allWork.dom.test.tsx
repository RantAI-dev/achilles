import { expectAbsent } from '../../../../test/expectAbsent';
import { afterEach, describe, expect, it } from 'bun:test';
import React, { useState } from 'react';
import { act, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { AccessProvider } from '../../../../api/AccessProvider';
import { demoRuntime } from '../../../../api/demoRuntime';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { getCollaboratorIdsForGuest } from '../../../../lib/permissions';
import { AchillesProvider, useAchilles } from '../../../../store/AchillesContext';
import type { WorkDestination, WorkSurface } from '../../workSurface';
import { useWorkTeams } from '../../workTeams/useWorkTeams';
import { propertyValue } from './pickProperty';
import { AllWork, WorkInspector } from '../index';

type App = ReturnType<typeof useAchilles>;

function WorkHarness({ openCalls, inspector = true }: { openCalls: WorkDestination[]; inspector?: boolean }) {
  const app = useAchilles();
  const teams = useWorkTeams();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const surface: WorkSurface = {
    teams,
    items: app.tasks,
    projects: app.projects,
    open: (destination) => {
      openCalls.push(destination);
      if (destination.kind === 'item') setSelectedId(destination.id);
    },
    inContext: (task, key) => {
      if (key.startsWith('project:')) return task.projectId === key.slice(8);
      if (key.startsWith('product:')) {
        return !!task.projectId && teams.productProjects(key).includes(task.projectId);
      }
      return false;
    },
  };
  const selected = selectedId ? app.tasks.find((task) => task.id === selectedId) : undefined;
  return (
    <div>
      <AllWork {...surface} />
      {inspector && selected && (
        <WorkInspector {...surface} item={selected} onClose={() => setSelectedId(null)}>
          <button type="button">Open linked doc</button>
        </WorkInspector>
      )}
    </div>
  );
}

function mount(inspector = true) {
  const openCalls: WorkDestination[] = [];
  let app!: App;
  function Probe() {
    app = useAchilles();
    return null;
  }
  render(
    <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={['contacts']}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <Probe />
        <WorkHarness openCalls={openCalls} inspector={inspector} />
      </AchillesProvider>
    </AccessProvider>,
  );
  return { openCalls, app: () => app };
}

const ready = async (app: () => App) => {
  await waitFor(() => expect(app().tasks.length).toBeGreaterThan(0), { timeout: 4000 });
};

const dataTransfer = () => {
  const store = new Map<string, string>();
  return {
    setData: (type: string, value: string) => void store.set(type, value),
    getData: (type: string) => store.get(type) ?? '',
    get types() {
      return [...store.keys()];
    },
    dropEffect: 'none',
    effectAllowed: 'all',
  };
};

const drag = (card: HTMLElement, column: HTMLElement) => {
  const dt = dataTransfer();
  for (const [el, type] of [
    [card, 'dragStart'],
    [column, 'dragOver'],
    [column, 'drop'],
  ] as const) {
    const event = createEvent[type](el);
    Object.defineProperty(event, 'dataTransfer', { value: dt });
    fireEvent(el, event);
  }
};

// The demo session is shared by every file in the process: a test that acts as a guest must hand it back.
afterEach(() => demoRuntime!.fetch.reset());

describe('All Work registry', () => {
  it('lists every visible item once with search and archive controls', async () => {
    const { app } = mount(false);
    await ready(app);
    const unique = new Set(app().tasks.map((task) => task.id)).size;
    expect(screen.getByText(`${unique} items`)).toBeTruthy();
    const search = screen.getByLabelText('Search work list');
    const target = app().tasks[0]!;
    fireEvent.change(search, { target: { value: target.title } });
    expect(screen.getByText(target.key ?? target.title)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(screen.getByText(`${unique} items`)).toBeTruthy();

    const archivedProject = app().projects.find((project) => project.status !== 'archived')!;
    act(() => app().updateProject(archivedProject.id, { status: 'archived' }));
    const archivedKeys = app().tasks.filter((task) => task.projectId === archivedProject.id).map((task) => task.key);
    expect(archivedKeys.length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.queryAllByText(archivedKeys[0]!).length).toBe(0));
    fireEvent.click(screen.getByRole('button', { name: /^Filter/ }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Archived projects'), { target: { value: 'only' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply filters' }));
    await waitFor(() => expect(screen.getAllByText(archivedKeys[0]!).length).toBeGreaterThan(0));
  }, 20000);

  it('shows work as a tree, adds below a row and keeps the parent of a match in sight', async () => {
    const { app } = mount(false);
    await ready(app);
    const child = app().tasks.find((task) => task.key === 'WEB-101')!;
    const epic = app().tasks.find((task) => task.key === 'WEB-100')!;
    const rowOf = (title: string) => screen.getByRole('button', { name: title }).closest<HTMLElement>('[role="row"]')!;
    expect(rowOf(epic.title).getAttribute('aria-level')).toBe('1');
    expect(rowOf(child.title).getAttribute('aria-level')).toBe('2');
    expect(screen.getByRole('columnheader', { name: 'Project' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: `Collapse ${epic.title}` }));
    expectAbsent(screen.queryByRole('button', { name: child.title }));

    fireEvent.click(screen.getByRole('button', { name: 'Add work to WEB-100' }));
    const dialog = screen.getByRole('dialog');
    expect((within(dialog).getByLabelText('Parent') as HTMLSelectElement).value).toBe(epic.id);
    expect((within(dialog).getByLabelText('Project') as HTMLSelectElement).value).toBe(epic.projectId!);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    fireEvent.change(screen.getByLabelText('Search work list'), { target: { value: child.title } });
    expect(screen.getByRole('status', { name: 'Matching work' }).textContent).toBe('1 item');
    expect(rowOf(child.title).getAttribute('aria-level')).toBe('2');
    expect(screen.getByRole('checkbox', { name: 'Select WEB-101' })).toBeTruthy();
    expectAbsent(screen.queryByRole('checkbox', { name: 'Select WEB-100' }));
  }, 20000);

  it('creates work from the dialog including bug fields and No project', async () => {
    const { app, openCalls } = mount();
    await ready(app);
    fireEvent.click(screen.getByRole('button', { name: 'New work' }));
    let dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Check bug form' } });
    fireEvent.change(within(dialog).getByLabelText('Type'), { target: { value: 'Bug' } });
    fireEvent.change(within(dialog).getByLabelText('Project'), { target: { value: '__none__' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create work' }));
    expect(within(dialog).getByRole('alert').textContent).toContain('environment');
    const team = app().teams[0]!;
    fireEvent.change(within(dialog).getByLabelText('Environment'), { target: { value: 'Web · staging' } });
    fireEvent.change(within(dialog).getByLabelText('Severity'), { target: { value: 'Major' } });
    fireEvent.change(within(dialog).getByLabelText('Team'), { target: { value: team.id } });
    fireEvent.change(within(dialog).getByLabelText('Due date'), { target: { value: '2026-12-01' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expect(app().tasks.some((task) => task.title === 'Check bug form')).toBe(true));
    const created = app().tasks.find((task) => task.title === 'Check bug form')!;
    expect(created.issueType).toBe('bug');
    expect(created.projectId).toBeUndefined();
    expect(created.environment).toBe('Web · staging');
    expect(created.customFields?.severity).toBe('Major');
    await waitFor(() => expect(app().tasks.find((task) => task.id === created.id)?.teamId).toBe(team.id));
    expect(created.key?.startsWith('WRK-')).toBe(true);
    expect(openCalls.some((call) => call.kind === 'item' && call.id === created.id)).toBe(true);
    const aside = await screen.findByRole('complementary');
    expect(within(aside).getByRole('button', { name: 'Open linked doc' })).toBeTruthy();
  }, 20000);

  it('creates a custom type and applies its field, then bulk updates priority', async () => {
    const { app } = mount();
    await ready(app);
    fireEvent.click(screen.getByRole('button', { name: 'New work type' }));
    let dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Type name'), { target: { value: 'Partnership' } });
    fireEvent.change(within(dialog).getByLabelText('Required field'), { target: { value: 'Seats' } });
    fireEvent.change(within(dialog).getByLabelText('Field type'), { target: { value: 'number' } });
    fireEvent.change(within(dialog).getByLabelText('In review'), { target: { value: 'Negotiating' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add work type' }));
    await waitFor(() => expect(document.querySelectorAll('[role="dialog"]').length).toBe(0));

    fireEvent.click(screen.getByRole('button', { name: 'New work' }));
    dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Partner deal' } });
    fireEvent.change(within(dialog).getByLabelText('Type'), { target: { value: 'Partnership' } });
    fireEvent.change(within(dialog).getByLabelText('Seats'), { target: { value: '24' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expect(app().tasks.some((task) => task.title === 'Partner deal')).toBe(true));
    const created = app().tasks.find((task) => task.title === 'Partner deal')!;
    expect(created.workType).toBe('Partnership');
    expect(created.customFields?.Seats).toBe('24');
    expect(created.issueType).toBe('task');

    const inspector = await screen.findByRole('complementary', { name: /Partner deal|WRK-/ });
    expect(inspector).toBeTruthy();
    const seatField = screen.getByLabelText('Seats');
    fireEvent.change(seatField, { target: { value: '30' } });
    await waitFor(() => expect(app().tasks.find((task) => task.id === created.id)?.customFields?.Seats).toBe('30'));
    const workflow = screen.getByRole('button', { name: 'Set status to Negotiating' });
    expect(workflow).toBeTruthy();

    fireEvent.click(screen.getByRole('checkbox', { name: `Select ${created.key}` }));
    fireEvent.click(screen.getByRole('button', { name: 'Bulk edit' }));
    dialog = screen.getByRole('dialog', { name: /Bulk edit/ });
    fireEvent.change(within(dialog).getByLabelText('Priority'), { target: { value: 'urgent' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply changes' }));
    await waitFor(() => expect(app().tasks.find((task) => task.id === created.id)?.priority).toBe('urgent'));
    expect(propertyValue(inspector, 'Priority')).toBe('Urgent');
  }, 20000);

  it('groups by team, saves a board view and restores it while timeline stays consistent', async () => {
    const { app } = mount(false);
    await ready(app);
    act(() => {
      app().addTask({ title: 'No project alpha', projectId: undefined, assigneeId: app().currentUser.id });
    });
    await waitFor(() => expect(app().tasks.some((task) => task.title === 'No project alpha')).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: /^Filter/ }));
    let dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Project'), { target: { value: '__none__' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply filters' }));
    fireEvent.change(screen.getByLabelText('Search work list'), { target: { value: 'No project alpha' } });
    await waitFor(() => expect(screen.getByRole('status', { name: 'Matching work' }).textContent).toBe('1 item'));
    fireEvent.click(screen.getByRole('button', { name: 'Display options' }));
    dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Group by'), { target: { value: 'Team' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply display' }));
    fireEvent.click(screen.getByRole('button', { name: 'Board' }));
    expect(screen.getByRole('region', { name: 'No team' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save view' }));
    dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('View name'), { target: { value: 'No project board' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'No project board' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Timeline' }));
    expect(screen.getByRole('table', { name: 'Timeline table' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expectAbsent(screen.queryByText('1 item'));
    const savedSelect = screen.getByLabelText('Saved views') as HTMLSelectElement;
    const savedId = [...savedSelect.options].find((option) => option.text === 'No project board')!.value;
    fireEvent.change(savedSelect, { target: { value: savedId } });
    await waitFor(() => expect(screen.getByRole('status', { name: 'Matching work' }).textContent).toBe('1 item'));
    expect(screen.getByRole('region', { name: 'No team' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove saved view' }));
    expect([...(screen.getByLabelText('Saved views') as HTMLSelectElement).options].every((option) => option.text !== 'No project board')).toBe(true);
  }, 20000);

  it('refuses blocked board moves and applies ready moves with no hidden state', async () => {
    const { app } = mount(false);
    await ready(app);
    const project = app().projects.find((row) => row.status !== 'archived')!;
    let readyId = '';
    let blockedId = '';
    let prerequisiteId = '';
    act(() => {
      readyId = app().addTask({ title: 'Ready to finish', projectId: project.id, dueDate: '', startDate: '' });
      blockedId = app().addTask({ title: 'Blocked by prereq', projectId: project.id, dueDate: '', startDate: '' });
      prerequisiteId = app().addTask({ title: 'Prerequisite work', projectId: project.id, dueDate: '', startDate: '' });
    });
    const prereq = app().tasks.find((task) => task.id === prerequisiteId)!;
    act(() => {
      app().updateTask(blockedId, { blockedByKey: prereq.key });
    });
    expect(app().tasks.find((task) => task.id === blockedId)?.blockedByKey).toBe(prereq.key);
    fireEvent.click(screen.getByRole('button', { name: 'Board' }));
    const todo = screen.getByRole('region', { name: 'To do' });
    const blockedCard = within(todo).getByRole('button', { name: /Blocked by prereq/ });
    const readyCard = within(todo).getByRole('button', { name: /Ready to finish/ });
    const inProgress = screen.getByRole('region', { name: 'In progress' });
    drag(blockedCard, inProgress);
    expect(screen.getByRole('alert').textContent).toMatch(/Resolve the prerequisite|prerequisite/i);
    expect(app().tasks.find((task) => task.id === blockedId)?.status).toBe('todo');
    expect(within(screen.getByRole('region', { name: 'To do' })).getByRole('button', { name: /Blocked by prereq/ })).toBeTruthy();
    const done = screen.getByRole('region', { name: 'Done' });
    drag(readyCard, done);
    await waitFor(() => expect(app().tasks.find((task) => task.id === readyId)?.status).toBe('done'));
    await waitFor(() => expect(within(screen.getByRole('region', { name: 'Done' })).getByRole('button', { name: /Ready to finish/ })).toBeTruthy());
  }, 20000);

  it('creates unassigned work, filters and groups by Unassigned, and bulk-clears assignee in demo mode', async () => {
    const { app } = mount(false);
    await ready(app);
    fireEvent.click(screen.getByRole('button', { name: 'New work' }));
    const dialog = screen.getByRole('dialog');
    const assigneeSelect = within(dialog).getByLabelText('Assignee') as HTMLSelectElement;
    expect(assigneeSelect.options[0]?.textContent).toBe('Unassigned');
    expect(assigneeSelect.value).toBe(app().currentUser.id);
    fireEvent.change(assigneeSelect, { target: { value: '' } });
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Demo unassigned task' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create work' }));

    await waitFor(() => expect(app().tasks.some((task) => task.title === 'Demo unassigned task')).toBe(true));
    const created = app().tasks.find((task) => task.title === 'Demo unassigned task')!;
    expect(created.assigneeId).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /^Filter/ }));
    const filterDialog = screen.getByRole('dialog');
    fireEvent.change(within(filterDialog).getByLabelText('Assignee'), { target: { value: '__none__' } });
    fireEvent.click(within(filterDialog).getByRole('button', { name: 'Apply filters' }));
    expect(await screen.findByText('Demo unassigned task')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Board' }));
    expect(screen.getAllByText('Unassigned').length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    fireEvent.click(screen.getByRole('button', { name: 'Display options' }));
    const displayDialog = screen.getByRole('dialog');
    fireEvent.change(within(displayDialog).getByLabelText('Group by'), { target: { value: 'Assignee' } });
    fireEvent.click(within(displayDialog).getByRole('button', { name: 'Apply display' }));
    expect(await screen.findByRole('region', { name: 'Unassigned' })).toBeTruthy();

    // Reset filter/group, add an assigned task, and bulk-clear its assignee to Unassigned.
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    let assignedId = '';
    act(() => {
      assignedId = app().addTask({
        title: 'Bulk clear target',
        projectId: undefined,
        assigneeId: app().currentUser.id,
      });
    });
    await screen.findByText('Bulk clear target');
    const assignedKey = app().tasks.find((task) => task.id === assignedId)!.key!;
    fireEvent.click(screen.getByRole('button', { name: /Bulk edit/ }));
    const bulkDialog = await screen.findByRole('dialog', { name: 'Bulk edit' });
    fireEvent.click(within(bulkDialog).getByRole('checkbox', { name: `Bulk select ${assignedKey}` }));
    fireEvent.change(within(bulkDialog).getByLabelText('Assignee'), { target: { value: '__none__' } });
    fireEvent.click(within(bulkDialog).getByRole('button', { name: 'Apply changes' }));
    await waitFor(() =>
      expect(app().tasks.find((task) => task.id === assignedId)?.assigneeId).toBeNull(),
    );
  }, 20000);

  it('hides reorder menu outside Manual order, reorders in Manual order, and explains grouping refusal in demo mode', async () => {
    const { app } = mount(false);
    await ready(app);
    let firstId = '';
    let secondId = '';
    act(() => {
      firstId = app().addTask({ title: 'Order Alpha', projectId: undefined, dueDate: '2026-12-20', startDate: '' });
      secondId = app().addTask({ title: 'Order Beta', projectId: undefined, dueDate: '2026-12-21', startDate: '' });
    });
    await screen.findByText('Order Alpha');
    const firstKey = app().tasks.find((t) => t.id === firstId)!.key!;
    const secondKey = app().tasks.find((t) => t.id === secondId)!.key!;

    // Outside Manual order (Due date sort), the reorder menu is not rendered.
    expectAbsent(screen.queryByRole('button', { name: `Order actions for ${secondKey}` }));

    // Switch to Manual order.
    fireEvent.click(screen.getByRole('button', { name: 'Display options' }));
    const displayDialog = screen.getByRole('dialog');
    fireEvent.change(within(displayDialog).getByLabelText('Sort by'), { target: { value: 'Manual order' } });
    fireEvent.click(within(displayDialog).getByRole('button', { name: 'Apply display' }));

    const rowOrder = () =>
      [...document.querySelectorAll('[data-work-id]')].map((el) => el.getAttribute('data-work-id'));
    const before = rowOrder();
    const firstPosBefore = before.indexOf(firstId);
    const secondPosBefore = before.indexOf(secondId);
    expect(firstPosBefore).toBeGreaterThanOrEqual(0);
    expect(secondPosBefore).toBeGreaterThanOrEqual(0);

    const targetKey = secondPosBefore > firstPosBefore ? secondKey : firstKey;
    const targetId = secondPosBefore > firstPosBefore ? secondId : firstId;
    fireEvent.click(screen.getByRole('button', { name: `Order actions for ${targetKey}` }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Move to top' }));

    await waitFor(() => {
      const after = rowOrder();
      expect(after.indexOf(targetId)).toBeLessThan(Math.max(firstPosBefore, secondPosBefore));
    });

    // Grouping in Manual order disables reordering with the grouping message (not "Clear filters").
    fireEvent.click(screen.getByRole('button', { name: 'Display options' }));
    const groupDialog = screen.getByRole('dialog');
    fireEvent.change(within(groupDialog).getByLabelText('Group by'), { target: { value: 'Assignee' } });
    fireEvent.click(within(groupDialog).getByRole('button', { name: 'Apply display' }));
    fireEvent.click(screen.getByRole('button', { name: `Order actions for ${targetKey}` }));
    expect(await screen.findByText('Turn off grouping to reorder work.')).toBeTruthy();
  }, 20000);

  it('offers closed-by-default Acceptance criteria and row-based Checklist for every work type in demo mode and resets between items', async () => {
    const { app } = mount(false);
    await ready(app);

    fireEvent.click(screen.getByRole('button', { name: 'New work' }));
    const dialog = await screen.findByRole('dialog');

    // Closed at first.
    const acceptanceToggle = within(dialog).getByRole('button', { name: /Acceptance criteria/ });
    const checklistToggle = within(dialog).getByRole('button', { name: /Checklist/ });
    expect(acceptanceToggle.getAttribute('aria-expanded')).toBe('false');
    expect(checklistToggle.getAttribute('aria-expanded')).toBe('false');
    expectAbsent(within(dialog).queryByLabelText('Acceptance criteria'));
    expectAbsent(within(dialog).queryByLabelText('Checklist step 1'));

    // Switch type to Bug (requires environment & severity); Acceptance & Checklist stay available.
    fireEvent.change(within(dialog).getByLabelText('Type'), { target: { value: 'Bug' } });
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Demo bug with checklist' } });
    fireEvent.change(within(dialog).getByLabelText('Environment'), { target: { value: 'Web' } });
    fireEvent.change(within(dialog).getByLabelText('Severity'), { target: { value: 'Major' } });

    fireEvent.click(within(dialog).getByRole('button', { name: /Acceptance criteria/ }));
    fireEvent.change(within(dialog).getByLabelText('Acceptance criteria'), {
      target: { value: 'No console errors on save.' },
    });

    fireEvent.click(within(dialog).getByRole('button', { name: /Checklist/ }));
    fireEvent.paste(within(dialog).getByLabelText('Checklist step 1'), {
      clipboardData: { getData: () => 'Reproduce locally\nWrite regression test\nVerify fix' },
    });
    // Move row 2 down with button.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move step 2 down' }));
    expect((within(dialog).getByLabelText('Checklist step 2') as HTMLInputElement).value).toBe('Verify fix');
    expect((within(dialog).getByLabelText('Checklist step 3') as HTMLInputElement).value).toBe('Write regression test');

    // Press Enter on row 3, then Backspace on empty row 4 to remove it.
    fireEvent.keyDown(within(dialog).getByLabelText('Checklist step 3'), { key: 'Enter' });
    const step4 = await within(dialog).findByLabelText('Checklist step 4');
    fireEvent.keyDown(step4, { key: 'Backspace' });
    await waitFor(() => expectAbsent(within(dialog).queryByLabelText('Checklist step 4')));

    fireEvent.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expect(app().tasks.some((t) => t.title === 'Demo bug with checklist')).toBe(true));
    const created = app().tasks.find((t) => t.title === 'Demo bug with checklist')!;
    expect(created.acceptance).toBe('No console errors on save.');
    expect(created.subtasks?.map((s) => s.title)).toEqual([
      'Reproduce locally',
      'Verify fix',
      'Write regression test',
    ]);

    // Open New work again: both optional disclosures are closed and empty.
    fireEvent.click(screen.getByRole('button', { name: 'New work' }));
    const secondDialog = await screen.findByRole('dialog');
    expect(
      within(secondDialog).getByRole('button', { name: /Acceptance criteria/ }).getAttribute('aria-expanded'),
    ).toBe('false');
    expect(
      within(secondDialog).getByRole('button', { name: /Checklist/ }).getAttribute('aria-expanded'),
    ).toBe('false');
    expectAbsent(within(secondDialog).queryByLabelText('Acceptance criteria'));
    fireEvent.click(within(secondDialog).getByRole('button', { name: /Acceptance criteria/ }));
    expect((within(secondDialog).getByLabelText('Acceptance criteria') as HTMLTextAreaElement).value).toBe('');
  }, 20000);

  it('restricts a guest in New work to visible collaborators, hides internal teams, and hides Request type and New work type', async () => {
    const { app } = mount();
    await ready(app);
    const guest = app().users.find((user) => user.orgRole === 'guest')!;
    const allowedCollaborators = getCollaboratorIdsForGuest(
      guest,
      [],
      app().projects,
      app().spaces,
      app().teams,
    );
    const hiddenMember = app().users.find(
      (user) => user.id !== guest.id && !allowedCollaborators.has(user.id),
    );
    expect(hiddenMember).toBeTruthy();

    act(() => app().switchCurrentUser(guest.id));
    await waitFor(() => expect(app().currentUser.id).toBe(guest.id));

    expectAbsent(screen.queryByRole('button', { name: 'New work type' }));
    fireEvent.click(screen.getByRole('button', { name: 'New work' }));
    const dialog = await screen.findByRole('dialog', { name: 'New work' });

    const assigneeSelect = within(dialog).getByLabelText('Assignee') as HTMLSelectElement;
    const assigneeValues = [...assigneeSelect.options].map((option) => option.value);
    expect(assigneeValues).toContain(guest.id);
    expect(assigneeValues).not.toContain(hiddenMember!.id);

    const teamSelect = within(dialog).getByLabelText('Team') as HTMLSelectElement;
    expect([...teamSelect.options].map((option) => option.textContent)).toEqual(['No team']);

    const typeSelect = within(dialog).getByLabelText('Type') as HTMLSelectElement;
    expect([...typeSelect.options].map((option) => option.value)).not.toContain('Request');
  }, 20000);
});
