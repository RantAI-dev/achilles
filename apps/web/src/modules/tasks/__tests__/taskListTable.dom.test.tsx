import { describe, expect, it } from 'bun:test';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TaskListTable } from '../TaskListTable';
import type { TaskItem, UserProfile } from '../../../types/achilles';

const task = (key: string, dueDate: string, priority: TaskItem['priority']): TaskItem =>
  ({
    id: key,
    key,
    title: `Task ${key}`,
    completed: false,
    status: 'todo',
    dueDate,
    bucket: 'upcoming',
    priority,
    sourceType: 'manual',
    sourceLabel: '',
    sourceModule: 'tasks',
    assigneeId: 'u1',
  }) as TaskItem;

const person = { id: 'u1', name: 'Alex Morgan', initials: 'AM', avatarColor: 'bg-sky-200' } as unknown as UserProfile;

const tasks = [
  task('WEB-10', '2026-12-12', 'low'),
  task('WEB-9', '', 'urgent'),
  task('WEB-2', '2026-12-11', 'medium'),
  task('WEB-11', '2026-12-12', 'high'),
];

const keys = () =>
  within(screen.getAllByRole('rowgroup')[1])
    .getAllByRole('row')
    .map((r) => r.querySelector('td:nth-child(2)')?.textContent);

const renderTable = () =>
  render(
    <TaskListTable tasks={tasks} projects={[]} getUser={() => person} selectedId={null} onOpen={() => {}} onToggle={() => {}} empty="No tasks" showProject={false} />
  );

describe('TaskListTable sorting', () => {
  it('sorts keys by their number, so WEB-9 comes before WEB-10', async () => {
    const user = userEvent.setup();
    renderTable();
    await user.click(screen.getByRole('button', { name: /Key/ }));
    expect(keys()).toEqual(['WEB-2', 'WEB-9', 'WEB-10', 'WEB-11']);
  });

  it('sorts by due date, then priority, with undated tasks last in both directions', async () => {
    const user = userEvent.setup();
    renderTable();
    const due = screen.getByRole('button', { name: /Due/ });
    await user.click(due);
    expect(keys()).toEqual(['WEB-2', 'WEB-11', 'WEB-10', 'WEB-9']);
    await user.click(due);
    expect(keys()).toEqual(['WEB-11', 'WEB-10', 'WEB-2', 'WEB-9']);
  });

  it('disables reordering with a clear message while a column sort is active and restores it when cleared', async () => {
    const user = userEvent.setup();
    const moves: string[] = [];
    render(
      <TaskListTable
        tasks={tasks}
        projects={[]}
        getUser={() => person}
        selectedId={null}
        onOpen={() => {}}
        onToggle={() => {}}
        empty="No tasks"
        showProject={false}
        reorder={{
          enabled: true,
          disabledReason: null,
          onMove: (id) => moves.push(id),
        }}
      />,
    );

    // Clicking Key turns on ascending column sort -> reorder disabled with exact reason.
    const keyHeader = screen.getByRole('button', { name: /Key/ });
    await user.click(keyHeader);
    await user.click(screen.getByRole('button', { name: 'Order actions for WEB-9' }));
    expect(await screen.findByText('Clear column sort to reorder work.')).toBeTruthy();
    await user.keyboard('{Escape}');

    // Cycle Key sort twice (desc -> off) -> reorder works again.
    await user.click(keyHeader);
    await user.click(keyHeader);
    await user.click(screen.getByRole('button', { name: 'Order actions for WEB-9' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Move up' }));
    expect(moves).toEqual(['WEB-9']);
  });
});
