import { describe, expect, it, mock } from 'bun:test';
import { createEvent, fireEvent, render, screen, within } from '@testing-library/react';
import { TaskBoard } from '../TaskBoard';
import type { TaskItem, UserProfile } from '../../../types/achilles';

const task = (id: string, status: TaskItem['status']): TaskItem =>
  ({
    id,
    key: id.toUpperCase(),
    title: `Task ${id}`,
    completed: status === 'done',
    status,
    dueDate: '',
    bucket: 'upcoming',
    priority: 'medium',
    sourceType: 'manual',
    sourceLabel: '',
    sourceModule: 'tasks',
    assigneeId: 'u1',
  }) as TaskItem;

const user = { id: 'u1', name: 'Alex Morgan', initials: 'AM', avatarColor: 'bg-sky-200' } as unknown as UserProfile;

/** jsdom has no DataTransfer, so the drag events carry a small stand-in. */
const dataTransfer = () => {
  const store = new Map<string, string>();
  return {
    setData: (t: string, v: string) => void store.set(t, v),
    getData: (t: string) => store.get(t) ?? '',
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
    const ev = createEvent[type](el);
    Object.defineProperty(ev, 'dataTransfer', { value: dt });
    fireEvent(el, ev);
  }
};

const setup = (tasks: TaskItem[], backlogInTodo = false) => {
  const onMove = mock();
  render(
    <TaskBoard
      tasks={tasks}
      getUser={() => user}
      epicsById={new Map()}
      selectedId={null}
      onOpen={() => {}}
      onMove={onMove}
      backlogInTodo={backlogInTodo}
    />
  );
  return { onMove, column: (name: string) => screen.getByRole('region', { name }) };
};

describe('TaskBoard', () => {
  it('moves a card to the status of the column it is dropped on', () => {
    const { onMove, column } = setup([task('a', 'todo'), task('b', 'in_progress')]);
    drag(within(column('To do')).getByRole('button', { name: /Task a/ }), column('In review'));
    expect(onMove).toHaveBeenCalledWith('a', 'in_review');
  });

  it('does nothing when a card is dropped back on its own column', () => {
    const { onMove, column } = setup([task('a', 'todo')]);
    drag(within(column('To do')).getByRole('button', { name: /Task a/ }), column('To do'));
    expect(onMove).not.toHaveBeenCalled();
  });

  it('shows backlog items under To do on my tasks, and leaves them there on a drop', () => {
    const { onMove, column } = setup([task('a', 'backlog')], true);
    const card = within(column('To do')).getByRole('button', { name: /Task a/ });
    drag(card, column('To do'));
    expect(onMove).not.toHaveBeenCalled();
  });

  it('changes status without dragging through the next-step button on each card', () => {
    const { onMove, column } = setup([task('a', 'todo'), task('b', 'in_progress'), task('c', 'in_review'), task('d', 'done')]);
    const step = (col: string, name: RegExp) => fireEvent.click(within(column(col)).getByRole('button', { name }));
    step('To do', /^Start: move to In progress$/);
    step('In progress', /^Review: move to In review$/);
    step('In review', /^Done: move to Done$/);
    step('Done', /^Reopen: move to To do$/);
    expect(onMove.mock.calls).toEqual([
      ['a', 'in_progress'],
      ['b', 'in_review'],
      ['c', 'done'],
      ['d', 'todo'],
    ]);
  });

  it('starts a backlog item shown under To do on my tasks', () => {
    const { onMove, column } = setup([task('a', 'backlog')], true);
    fireEvent.click(within(column('To do')).getByRole('button', { name: /^Start:/ }));
    expect(onMove).toHaveBeenCalledWith('a', 'in_progress');
  });
});
