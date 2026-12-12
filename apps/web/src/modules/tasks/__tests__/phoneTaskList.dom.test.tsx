import { describe, expect, it, mock } from 'bun:test';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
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

const projects = [{ id: 'p1', name: 'Q4 Launch', color: '#5fb06c' }] as TaskProject[];

const setup = (tasks: TaskItem[], grouping: 'due' | 'status' = 'due') => {
  const onToggle = mock(() => {});
  const onMoveDue = mock(() => {});
  const onOpen = mock(() => {});
  render(
    <PhoneTaskList tasks={tasks} projects={projects} grouping={grouping} onOpen={onOpen} onToggle={onToggle} onMoveDue={onMoveDue} empty="Nothing here" />
  );
  return { onToggle, onMoveDue, onOpen };
};

const swipe = (row: HTMLElement, dx: number) => {
  fireEvent.pointerDown(row, { clientX: 200, clientY: 10, pointerId: 1, pointerType: 'touch' });
  fireEvent.pointerMove(row, { clientX: 200 + dx / 2, clientY: 10, pointerId: 1, pointerType: 'touch' });
  fireEvent.pointerMove(row, { clientX: 200 + dx, clientY: 10, pointerId: 1, pointerType: 'touch' });
  fireEvent.pointerUp(row, { clientX: 200 + dx, clientY: 10, pointerId: 1, pointerType: 'touch' });
};

describe('PhoneTaskList', () => {
  it('groups by due date in order, overdue first', () => {
    setup([task('a', 3), task('b', -1), task('c', 1), task('d', 20), task('e', null)]);
    const headings = screen.getAllByRole('heading').map((h) => h.textContent);
    expect(headings).toEqual(['Overdue1', 'Tomorrow1', 'This week1', 'Later1', 'No due date1']);
  });

  it('groups by status when asked, which stands in for the board', () => {
    setup([task('a', 0, 'in_progress'), task('b', 0, 'todo'), task('c', 1, 'todo')], 'status');
    expect(within(screen.getByRole('region', { name: 'To do' })).getAllByRole('listitem')).toHaveLength(2);
    expect(within(screen.getByRole('region', { name: 'In progress' })).getAllByRole('listitem')).toHaveLength(1);
  });

  it('completes from the check after its short confirmation beat', async () => {
    const { onToggle, onOpen } = setup([task('a', 0)]);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Complete Task a' }));
    expect(screen.getByRole('checkbox', { name: 'Complete Task a' }).getAttribute('aria-checked')).toBe('true');
    await act(() => new Promise((r) => setTimeout(r, 450)));
    expect(onToggle).toHaveBeenCalledWith('a');
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('swipe left past the commit point moves the task to tomorrow; a short drag does nothing', async () => {
    const { onMoveDue, onOpen } = setup([task('a', 0)]);
    const row = screen.getByRole('button', { name: /Task a/ });
    swipe(row, -(SWIPE_COMMIT_PX - 20));
    await act(() => new Promise((r) => setTimeout(r, 300)));
    expect(onMoveDue).not.toHaveBeenCalled();
    swipe(row, -(SWIPE_COMMIT_PX + 20));
    await act(() => new Promise((r) => setTimeout(r, 300)));
    expect(onMoveDue).toHaveBeenCalledWith('a', addDaysIso(WORKSPACE_TODAY_ISO, 1));
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('swipe right completes', async () => {
    const { onToggle } = setup([task('a', 0)]);
    swipe(screen.getByRole('button', { name: /Task a/ }), SWIPE_COMMIT_PX + 20);
    await act(() => new Promise((r) => setTimeout(r, 700)));
    expect(onToggle).toHaveBeenCalledWith('a');
  });

  it('a tap opens the task', () => {
    const { onOpen } = setup([task('a', 0)]);
    fireEvent.click(screen.getByRole('button', { name: /Task a/ }));
    expect(onOpen).toHaveBeenCalledWith('a');
  });
});
