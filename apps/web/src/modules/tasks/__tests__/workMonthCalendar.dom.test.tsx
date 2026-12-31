import { describe, expect, it, mock } from 'bun:test';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { WorkMonthCalendar } from '../WorkMonthCalendar';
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
});
