import React, { useState } from 'react';
import { ArrowRight, CheckSquare, Layers, MessageSquare } from 'lucide-react';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { cn } from '../../lib/cn';
import { formatTaskDueDate, isTaskOverdue } from '../../lib/taskDates';
import type { TaskItem, TaskStatus, UserProfile } from '../../types/achilles';
import { PriorityIcon, PRIORITY_TEXT, ptsText, STATUS_TEXT, STATUS_TONE_CLASS, StatusIcon, TypeIcon } from './taskVisuals';
import { UnassignedAvatar } from './UnassignedMark';

const COLUMNS: TaskStatus[] = ['todo', 'in_progress', 'in_review', 'done'];
const DRAG_TYPE = 'application/x-achilles-task';
/** The step each column's cards offer, so status changes without dragging (keyboard, touch). */
const NEXT_STEP: Partial<Record<TaskStatus, { to: TaskStatus; label: string }>> = {
  todo: { to: 'in_progress', label: 'Start' },
  in_progress: { to: 'in_review', label: 'Review' },
  in_review: { to: 'done', label: 'Done' },
  done: { to: 'todo', label: 'Reopen' },
};

export interface TaskBoardProps {
  tasks: TaskItem[];
  getUser: (id: string) => UserProfile;
  epicsById: Map<string, TaskItem>;
  selectedId: string | null;
  onOpen: (id: string) => void;
  onMove: (id: string, status: TaskStatus) => void;
  /** My tasks has no backlog column, so backlog items wait in To do. */
  backlogInTodo?: boolean;
}

const Meta: React.FC<{ icon: React.ReactNode; children: React.ReactNode; label: string }> = ({ icon, children, label }) => (
  <Tooltip content={label}>
    <span className="inline-flex items-center gap-1 whitespace-nowrap text-xs tabular-nums text-fg-3" aria-label={label}>
      {icon}
      {children}
    </span>
  </Tooltip>
);

const BoardCard: React.FC<{
  task: TaskItem;
  epic?: TaskItem;
  assignee: UserProfile | null;
  selected: boolean;
  dragging: boolean;
  onOpen: () => void;
  onDragStart: (e: React.DragEvent) => void;
  onDragEnd: () => void;
  /** The next status for this card's column, offered as a button in the card's top-right corner. */
  step?: { to: TaskStatus; label: string };
  onStep: (to: TaskStatus) => void;
}> = ({ task, epic, assignee, selected, dragging, onOpen, onDragStart, onDragEnd, step, onStep }) => {
  const late = isTaskOverdue(task.dueDate, task.completed, task.status);
  const subtasks = task.subtasks?.length ?? 0;
  const subtasksDone = task.subtasks?.filter((s) => s.done).length ?? 0;
  const comments = task.comments?.length ?? 0;
  return (
    <div className="group/card @container relative">
      <button
        type="button"
        draggable
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        onClick={onOpen}
        aria-pressed={selected}
        className={cn(
          'flex w-full flex-col gap-2 rounded-lg border bg-card p-3 text-left cursor-pointer select-none',
          'transition-[border-color,background-color,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
          selected ? 'border-transparent bg-brand-soft' : 'border-border hover:border-fg-3/40',
          dragging && 'opacity-40'
        )}
      >
        <span className="flex items-center gap-1.5 text-xs text-fg-3">
          <TypeIcon type={task.issueType} className="h-3 w-3" />
          <span className="truncate whitespace-nowrap tabular-nums">{task.key ?? '—'}</span>
          <span className="ml-auto inline-flex" aria-label={`${PRIORITY_TEXT[task.priority]} priority`}>
            <PriorityIcon priority={task.priority} className="h-3 w-3 text-fg-2" />
          </span>
        </span>
        <span
          className={cn(
            'line-clamp-2 text-[13.5px] font-medium leading-snug',
            task.completed ? 'text-fg-3 line-through decoration-border' : 'text-foreground'
          )}
        >
          {task.title}
        </span>
        {epic && (
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-fg-2">
            <span className="cal-tone-purple inline-flex text-[var(--ce-bar)]">
              <Layers className="h-3 w-3" />
            </span>
            <span className="truncate">{epic.title}</span>
          </span>
        )}
        <span className="flex min-h-5 flex-wrap items-center gap-x-3 gap-y-1 whitespace-nowrap">
          {task.dueDate && (
            <span className={cn('text-xs tabular-nums', late ? 'cal-tone-red font-medium text-[var(--ce-text)]' : 'text-fg-2')}>
              {formatTaskDueDate(task.dueDate, { completed: task.completed, status: task.status })}
            </span>
          )}
          {subtasks > 0 && (
            <Meta icon={<CheckSquare className="h-3 w-3" />} label={`${subtasksDone} of ${subtasks} subtasks done`}>
              {subtasksDone}/{subtasks}
            </Meta>
          )}
          {comments > 0 && (
            <Meta icon={<MessageSquare className="h-3 w-3" />} label={`${comments} comment${comments === 1 ? '' : 's'}`}>
              {comments}
            </Meta>
          )}
          {task.storyPoints !== undefined && <span className="text-xs tabular-nums text-fg-3">{ptsText(task.storyPoints)}</span>}
          {assignee ? (
            <span className="ml-auto inline-flex" aria-label={`Assigned to ${assignee.name}`}>
              <UserAvatar user={assignee} size="xs" />
            </span>
          ) : (
            <span className="ml-auto inline-flex">
              <UnassignedAvatar size="xs" />
            </span>
          )}
        </span>
      </button>
      {step && (
        <button
          type="button"
          onClick={() => onStep(step.to)}
          aria-label={`${step.label}: move to ${STATUS_TEXT[step.to]}`}
          className={cn(
            'absolute right-1.5 top-2 inline-flex h-6 items-center gap-1 rounded-md bg-card px-1.5 text-xs font-medium text-fg-2 cursor-pointer',
            'transition-[opacity,background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]',
            'hover:bg-hover hover:text-foreground active:scale-[0.97]',
            'focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
            '[@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/card:opacity-100 [@media(hover:hover)]:group-focus-within/card:opacity-100',
            selected && 'bg-brand-soft'
          )}
        >
          {step.label}
          <ArrowRight className="h-3 w-3 @max-[11rem]:hidden" />
        </button>
      )}
    </div>
  );
};

/**
 * Four status columns without boxes. Cards drag between columns (the card stays under the pointer,
 * the column it would land in lights up). Each card also offers its next step (Start, Review, Done,
 * Reopen) as a button, so status changes from the keyboard and on touch without dragging.
 */
export const TaskBoard: React.FC<TaskBoardProps> = ({ tasks, getUser, epicsById, selectedId, onOpen, onMove, backlogInTodo }) => {
  const [dragId, setDragId] = useState<string | null>(null);
  const [over, setOver] = useState<TaskStatus | null>(null);
  const columnOf = (t: TaskItem): TaskStatus => (backlogInTodo && t.status === 'backlog' ? 'todo' : t.status);

  return (
    <div className="-mx-1.5 grid min-h-0 flex-1 grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
      {COLUMNS.map((status) => {
        const items = tasks.filter((t) => columnOf(t) === status);
        const dragged = dragId ? tasks.find((t) => t.id === dragId) : undefined;
        const target = over === status && dragged !== undefined && columnOf(dragged) !== status;
        return (
          <section
            key={status}
            aria-label={STATUS_TEXT[status]}
            onDragOver={(e) => {
              if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              if (over !== status) setOver(status);
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver((o) => (o === status ? null : o));
            }}
            onDrop={(e) => {
              e.preventDefault();
              const id = e.dataTransfer.getData(DRAG_TYPE);
              const task = tasks.find((t) => t.id === id);
              if (task && columnOf(task) !== status) onMove(id, status);
              setOver(null);
              setDragId(null);
            }}
            className={cn(
              'flex min-h-[320px] flex-col gap-2 rounded-xl p-1.5 transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]',
              target && 'bg-hover'
            )}
          >
            <header className="flex h-8 items-center gap-2 px-1.5">
              <span className={cn(STATUS_TONE_CLASS[status], 'inline-flex shrink-0 text-[var(--ce-bar)]')}>
                <StatusIcon status={status} />
              </span>
              <h3 className="truncate whitespace-nowrap text-[13px] font-medium text-foreground">{STATUS_TEXT[status]}</h3>
              <span className="text-[13px] tabular-nums text-fg-3">{items.length}</span>
            </header>
            {items.length === 0 ? (
              <p className={cn('px-1.5 py-2 text-[13px] text-fg-3 transition-opacity duration-150', target && 'opacity-0')}>No tasks</p>
            ) : (
              items.map((task) => (
                <BoardCard
                  key={task.id}
                  task={task}
                  epic={task.epicId ? epicsById.get(task.epicId) : undefined}
                  assignee={task.assigneeId ? getUser(task.assigneeId) : null}
                  selected={selectedId === task.id}
                  dragging={dragId === task.id}
                  onOpen={() => onOpen(task.id)}
                  onDragStart={(e) => {
                    e.dataTransfer.setData(DRAG_TYPE, task.id);
                    e.dataTransfer.effectAllowed = 'move';
                    setDragId(task.id);
                  }}
                  onDragEnd={() => {
                    setDragId(null);
                    setOver(null);
                  }}
                  step={NEXT_STEP[status]}
                  onStep={(to) => onMove(task.id, to)}
                />
              ))
            )}
          </section>
        );
      })}
    </div>
  );
};
