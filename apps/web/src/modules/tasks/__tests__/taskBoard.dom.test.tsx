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
});
