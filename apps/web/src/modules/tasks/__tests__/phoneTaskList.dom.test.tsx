import { beforeEach, describe, expect, it, mock } from 'bun:test';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { toast, type Action, type ToastT } from 'sonner';
import { PhoneTaskList } from '../PhoneTaskList';
import { SWIPE_COMMIT_PX } from '../PhoneSwipeRow';
import { addDaysIso, WORKSPACE_TODAY_ISO } from '../../../lib/taskDates';
import type { TaskItem, TaskProject } from '../../../types/achilles';

const task = (id: string, dueInDays: number | null, status: TaskItem['status'] = 'todo'): TaskItem =>
  ({
    id,
    key: id.toUpperCase(),
    title: `Task ${id}`,
    completed: false,
    status,
    dueDate: dueInDays === null ? '' : addDaysIso(WORKSPACE_TODAY_ISO, dueInDays),
    bucket: 'upcoming',
    priority: 'medium',
    projectId: 'p1',
    sourceType: 'manual',
    sourceLabel: '',
    sourceModule: 'tasks',
    assigneeId: 'u1',
  }) as TaskItem;

const done = (id: string, dueInDays: number): TaskItem => ({ ...task(id, dueInDays, 'done'), completed: true });

const projects = [{ id: 'p1', name: 'Q4 Launch', color: '#5fb06c' }] as TaskProject[];

type Patch = Partial<Omit<TaskItem, 'id'>>;

const setup = (tasks: TaskItem[], { grouping = 'due', allow = true }: { grouping?: 'due' | 'status'; allow?: boolean } = {}) => {
  const onUpdate = mock((_id: string, _patch: Patch) => allow);
  const onOpen = mock((_id: string) => {});
  render(<PhoneTaskList tasks={tasks} projects={projects} grouping={grouping} onOpen={onOpen} onUpdate={onUpdate} empty="Nothing here" />);
  return { onUpdate, onOpen };
};

const tomorrow = addDaysIso(WORKSPACE_TODAY_ISO, 1);
const at = (x: number, pointerId = 1) => ({ clientX: x, clientY: 10, pointerId, pointerType: 'touch', isPrimary: pointerId === 1 });
const drag = (el: HTMLElement, dx: number) => {
  fireEvent.pointerDown(el, at(200));
  fireEvent.pointerMove(el, at(200 + dx / 2));
  fireEvent.pointerMove(el, at(200 + dx));
};
const swipe = (el: HTMLElement, dx: number) => {
  drag(el, dx);
  fireEvent.pointerUp(el, at(200 + dx));
};
const PAST = SWIPE_COMMIT_PX + 20;
const row = (id = 'a') => screen.getByRole('button', { name: `Task ${id}` });
const circle = (id = 'a') => screen.getByRole('checkbox', { name: `Complete Task ${id}` });
const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));

let before = 0;
beforeEach(() => {
  before = toast.getHistory().length;
});
/** The toasts of this test: what they say, and their Undo. */
const said = () => (toast.getHistory().slice(before) as ToastT[]).map((t) => ({ text: t.title, undo: () => (t.action as Action).onClick({} as never) }));

describe('PhoneTaskList', () => {
  it('groups by due date in order, overdue first, and sorts each group by date', () => {
    setup([task('a', 6), task('b', -1), task('c', 1), task('d', 20), task('e', null), task('f', 3), task('g', 10)]);
    expect(screen.getAllByRole('heading').map((h) => h.textContent)).toEqual(['Overdue1', 'Tomorrow1', 'Next 7 days2', 'Later2', 'No due date1']);
    const titles = (group: string) => within(screen.getByRole('region', { name: group })).getAllByRole('button').map((b) => b.textContent);
    expect(titles('Next 7 days')).toEqual(['Task f', 'Task a']);
    expect(titles('Later')).toEqual(['Task g', 'Task d']);
  });

  it('shows how late an overdue task is', () => {
    setup([task('a', -1)]);
    expect(within(screen.getByRole('region', { name: 'Overdue' })).queryByText('Yesterday') !== null).toBe(true);
  });

  it('lists old finished tasks under Earlier, not Today', () => {
    setup([done('a', -9), done('b', -3), done('c', 0)]);
    expect(screen.getAllByRole('heading').map((h) => h.textContent)).toEqual(['Today1', 'Earlier2']);
  });

  it('groups by status when asked, which stands in for the board', () => {
    setup([task('a', 0, 'in_progress'), task('b', 0, 'todo'), task('c', 1, 'todo')], { grouping: 'status' });
    expect(within(screen.getByRole('region', { name: 'To do' })).getAllByRole('listitem')).toHaveLength(2);
    expect(within(screen.getByRole('region', { name: 'In progress' })).getAllByRole('listitem')).toHaveLength(1);
  });

  it('opens the task from its title, which holds no other control', () => {
    const { onOpen } = setup([task('a', 0)]);
    expect(row().contains(circle())).toBe(false);
    expect(circle().closest('button, [role="button"]') === circle()).toBe(true);
    fireEvent.click(row());
    expect(onOpen.mock.calls).toEqual([['a']]);
  });

  it('completes once from the check, however often it is tapped, and does not open the task', async () => {
    const { onUpdate, onOpen } = setup([task('a', 0)]);
    fireEvent.click(circle());
    fireEvent.click(circle());
    expect(circle().getAttribute('aria-checked')).toBe('true');
    await wait(450);
    expect(onUpdate.mock.calls).toEqual([['a', { status: 'done' }]]);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('Undo gives the status back that the task had', async () => {
    const { onUpdate } = setup([task('a', 0, 'in_progress')]);
    fireEvent.click(circle());
    await wait(450);
    expect(said().map((s) => s.text)).toEqual(['Completed A']);
    said()[0].undo();
    expect(onUpdate.mock.calls.at(-1)).toEqual(['a', { status: 'in_progress', completed: false }]);
  });

  it('says Reopened for a finished task, and nothing when the change is refused', async () => {
    const first = setup([done('a', 0)]);
    fireEvent.click(circle());
    await wait(450);
    expect(first.onUpdate.mock.calls).toEqual([['a', { status: 'todo' }]]);
    expect(said().map((s) => s.text)).toEqual(['Reopened A']);
    setup([task('b', 0)], { allow: false });
    fireEvent.click(circle('b'));
    await wait(450);
    expect(said()).toHaveLength(1);
  });
});

describe('swiping a row', () => {
  it('left past the commit point moves the task to tomorrow; a short drag does nothing', async () => {
    const { onUpdate, onOpen } = setup([task('a', 0)]);
    swipe(row(), -(SWIPE_COMMIT_PX - 20));
    await wait(300);
    expect(onUpdate).not.toHaveBeenCalled();
    swipe(row(), -PAST);
    await wait(300);
    expect(onUpdate.mock.calls).toEqual([['a', { dueDate: tomorrow }]]);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('left brings a later start date along, and Undo restores both', async () => {
    const later = { ...task('a', 20), startDate: addDaysIso(WORKSPACE_TODAY_ISO, 14) };
    const { onUpdate } = setup([later]);
    swipe(row(), -PAST);
    await wait(300);
    expect(onUpdate.mock.calls).toEqual([['a', { startDate: tomorrow, dueDate: tomorrow }]]);
    said()[0].undo();
    expect(onUpdate.mock.calls.at(-1)).toEqual(['a', { startDate: later.startDate, dueDate: later.dueDate }]);
  });

  it('left does nothing on a task that is done or already due tomorrow', async () => {
    const { onUpdate } = setup([done('a', 0), task('b', 1)]);
    swipe(row('a'), -PAST);
    swipe(row('b'), -PAST);
    await wait(300);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('right completes, also from the circle, and a row that stays comes back', async () => {
    const { onUpdate } = setup([task('a', 0)]);
    swipe(circle(), PAST);
    await wait(300);
    expect(onUpdate.mock.calls).toEqual([['a', { status: 'done' }]]);
    const moving = row().closest<HTMLElement>('[data-no-swipe]');
    expect(moving?.style.transform).toBe('translateX(0px)');
  });

  it('a cancelled gesture and a second finger do nothing', async () => {
    const { onUpdate } = setup([task('a', 0), task('b', 0)]);
    drag(row('a'), PAST);
    fireEvent.pointerCancel(row('a'), at(200 + PAST));
    drag(row('a'), PAST);
    fireEvent.pointerDown(row('b'), at(100, 2));
    fireEvent.pointerMove(row('b'), at(100 - PAST, 2));
    fireEvent.pointerUp(row('a'), at(200 + PAST));
    fireEvent.pointerUp(row('b'), at(100 - PAST, 2));
    await wait(300);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('a short drag does not swallow the next tap on the circle', async () => {
    const { onUpdate } = setup([task('a', 0)]);
    swipe(row(), 30);
    await wait(80);
    fireEvent.click(circle());
    await wait(450);
    expect(onUpdate).toHaveBeenCalledTimes(1);
  });
});
