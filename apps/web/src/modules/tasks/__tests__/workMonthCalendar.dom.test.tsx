import { describe, expect, it, mock } from 'bun:test';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { WorkMonthCalendar } from '../WorkMonthCalendar';
import { groupTasks } from '../PhoneTaskList';
import type { UserProfile } from '../../../types/achilles';
import { WORKSPACE_TODAY_ISO } from '../../../lib/taskDates';
import type { TaskItem } from '../../../types/achilles';

const task = (id: string, dueDate: string): TaskItem =>
  ({ id, title: `Task ${id}`, completed: false, status: 'todo', dueDate, priority: 'medium', assigneeId: 'u1' }) as TaskItem;

describe('WorkMonthCalendar', () => {
  it('puts work on its due day, opens it, and moves between months', () => {
    const onOpen = mock(() => {});
    render(<WorkMonthCalendar tasks={[task('a', WORKSPACE_TODAY_ISO), task('b', '')]} selectedId={null} onOpen={onOpen} />);
    const today = screen.getAllByRole('group').find((g) => g.getAttribute('aria-label')?.endsWith('1 due'));
    expect(today).toBeTruthy();
    fireEvent.click(within(today!).getByRole('button', { name: 'Task a' }));
    expect(onOpen).toHaveBeenCalledWith('a');
    expect(screen.getByText('1 without a due date')).toBeTruthy();

    const month = screen.getByRole('heading', { level: 2 }).textContent;
    fireEvent.click(screen.getByRole('button', { name: 'Next month' }));
    expect(screen.getByRole('heading', { level: 2 }).textContent).not.toBe(month);
    fireEvent.click(screen.getByRole('button', { name: 'Today' }));
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe(month);
  });

  it('keeps a busy day inside its cell and lists the rest behind +N more', async () => {
    const onOpen = mock(() => {});
    const busy = ['a', 'b', 'c', 'd', 'e'].map((id) => task(id, WORKSPACE_TODAY_ISO));
    render(<WorkMonthCalendar tasks={busy} selectedId={null} onOpen={onOpen} />);
    const today = screen.getAllByRole('group').find((g) => g.getAttribute('aria-label')?.endsWith('5 due'))!;
    expect(within(today).getAllByRole('button', { name: /^Task / })).toHaveLength(2);
    fireEvent.click(within(today).getByRole('button', { name: '+3 more' }));
    const day = await screen.findByRole('dialog', { name: /^Work due / });
    expect(within(day).getAllByRole('button', { name: /^Task / })).toHaveLength(5);
    fireEvent.click(within(day).getByRole('button', { name: 'Task e' }));
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith('e'));
    // The picked item opens, so the list closes instead of covering it.
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /^Work due / }) === null).toBe(true));
  });

  it('closes the +N more list when Enter opens an item from it', async () => {
    const onOpen = mock(() => {});
    const busy = ['a', 'b', 'c', 'd', 'e'].map((id) => task(id, WORKSPACE_TODAY_ISO));
    render(<WorkMonthCalendar tasks={busy} selectedId={null} onOpen={onOpen} />);
    const today = screen.getAllByRole('group').find((g) => g.getAttribute('aria-label')?.endsWith('5 due'))!;
    fireEvent.click(within(today).getByRole('button', { name: '+3 more' }));
    const day = await screen.findByRole('dialog', { name: /^Work due / });
    const item = within(day).getByRole('button', { name: 'Task d' });
    item.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith('d'));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /^Work due / }) === null).toBe(true));
  });

  it('places a due date in the old short form on its day', () => {
    render(<WorkMonthCalendar tasks={[task('a', 'Today')]} selectedId={null} onOpen={() => {}} />);
    expect(screen.getAllByRole('group').some((g) => g.getAttribute('aria-label')?.endsWith('1 due'))).toBe(true);
    expect(screen.queryByText('1 without a due date') === null).toBe(true);
  });

  it('places work on its publish date, falls back to the due date, and lists work without a date', () => {
    const onOpen = mock(() => {});
    const launch = { ...task('p', '2026-12-14'), publishDate: '2026-12-15' };
    render(<WorkMonthCalendar tasks={[launch, task('d', '2026-12-10'), task('u', '')]} selectedId={null} onOpen={onOpen} dateField="publish" label="Team calendar" />);
    const calendar = screen.getByRole('region', { name: 'Team calendar' });
    expect(within(calendar).getByRole('group', { name: /Dec 15, 1 entry$/ })).toBeTruthy();
    expect(within(calendar).getByRole('group', { name: /Dec 14, 0 entries$/ })).toBeTruthy();
    expect(within(calendar).getByRole('button', { name: 'Publication: Task p' })).toBeTruthy();
    expect(within(calendar).getByRole('button', { name: 'Deadline: Task d' })).toBeTruthy();
    expect(screen.getByText('1 without a date')).toBeTruthy();
  });

  it('groups work by assignee, by name, with unassigned work last', () => {
    const people = [{ id: 'u2', name: 'Zara' }, { id: 'u1', name: 'Adi' }] as UserProfile[];
    const tasks = [{ ...task('a', ''), assigneeId: 'u2' }, { ...task('b', ''), assigneeId: undefined }, task('c', '')] as TaskItem[];
    expect(groupTasks(tasks, 'assignee', [], people).map((g) => g.label)).toEqual(['Adi', 'Zara', 'Unassigned']);
  });
});
