import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AlertCircle, ArrowUp, ArrowUpRight, Plus, X } from 'lucide-react';
import type { CalendarHolidayMarker } from '../../components/ui/calendar';
import { CompleteCheck } from '../../components/ui/CompleteCheck';
import { DatePicker } from '../../components/ui/date-picker';
import { Select, type SelectOption } from '../../components/ui/select';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { cn } from '../../lib/cn';
import { WORKSPACE_TODAY_ISO, addDaysIso, isTaskOverdue } from '../../lib/taskDates';
import { useAchilles } from '../../store/AchillesContext';
import type { TaskIssueType, TaskItem, TaskPriority, TaskSprint, TaskStatus } from '../../types/achilles';
import { PriorityLabel, PRIORITY_TEXT, STATUS_TEXT, StatusBadge, TYPE_TEXT, TypeIcon } from './taskVisuals';

const STATUSES: TaskStatus[] = ['triage', 'backlog', 'todo', 'in_progress', 'in_review', 'done', 'declined'];
const PRIORITIES: TaskPriority[] = ['urgent', 'high', 'medium', 'low'];
const TYPES: TaskIssueType[] = ['epic', 'story', 'task', 'bug'];
const POINTS = ['1', '2', '3', '5', '8', '13'];

export interface TaskDetailPanelProps {
  task: TaskItem;
  onClose: () => void;
  onOpenTask: (id: string) => void;
  tasksByKey: ReadonlyMap<string, TaskItem>;
  assigneeOptions: SelectOption[];
  projectOptions: SelectOption[];
  /** Open sprints of the task's project. */
  sprints: TaskSprint[];
  /** Epics of the task's project that it can belong to. */
  epics: TaskItem[];
  /** End of the task's sprint (or the active one), for the "End of sprint" quick pick. */
  sprintEndDate?: string;
  weekStartsOn?: 0 | 1;
  workingDays?: readonly number[];
  holidayByDate?: ReadonlyMap<string, CalendarHolidayMarker>;
}

/** A textarea that grows with its text, so the title and description never scroll inside themselves. */
const GrowingText: React.FC<React.TextareaHTMLAttributes<HTMLTextAreaElement>> = ({ className, value, ...rest }) => {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = '0px';
    el.style.height = `${el.scrollHeight}px`;
  }, [value]);
  return (
    <textarea
      ref={ref}
      rows={1}
      value={value}
      className={cn(
        '-mx-2 block w-[calc(100%+1rem)] resize-none overflow-hidden rounded-md bg-transparent px-2 py-1 outline-none transition-colors duration-150 placeholder:text-fg-3 hover:bg-hover focus:bg-hover',
        className
      )}
      {...rest}
    />
  );
};

/** One row of the property list: a muted label on the left, the value (usually a borderless picker) on the right. */
const Prop: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <>
    <dt className="flex h-8 items-center text-[13px] text-fg-3">{label}</dt>
    <dd className="flex min-h-8 min-w-0 items-center">{children}</dd>
  </>
);

const Section: React.FC<{ title: string; aside?: React.ReactNode; children: React.ReactNode }> = ({ title, aside, children }) => (
  <section className="mt-7">
    <div className="mb-2 flex h-6 items-center justify-between">
      <h3 className="text-[13px] font-semibold text-foreground">{title}</h3>
      {aside && <span className="text-xs tabular-nums text-fg-3">{aside}</span>}
    </div>
    {children}
  </section>
);

/**
 * Task details as a property list (mockup C): title and description edit in place, every property is
 * a borderless value that opens its picker, then subtasks and comments without boxes.
 */
export const TaskDetailPanel: React.FC<TaskDetailPanelProps> = ({
  task,
  onClose,
  onOpenTask,
  tasksByKey,
  assigneeOptions,
  projectOptions,
  sprints,
  epics,
  sprintEndDate,
  weekStartsOn,
  workingDays,
  holidayByDate,
}) => {
  const { updateTask, toggleTaskSubtask, addTaskSubtask, addTaskComment, navigateToEntity, getUserById, projects } = useAchilles();
  const [subtask, setSubtask] = useState('');
  const [comment, setComment] = useState('');
  const set = (patch: Partial<Omit<TaskItem, 'id'>>) => updateTask(task.id, patch);

  // Esc closes the panel, unless the key belongs to a field, a menu or a dialog that handles it first.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const el = document.activeElement;
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return;
      // A closed Select keeps its listbox mounted, so ask whether any popup trigger is open instead.
      if (document.querySelector('[aria-haspopup][aria-expanded="true"], [role="dialog"]')) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const subtasks = task.subtasks ?? [];
  const doneCount = subtasks.filter((s) => s.done).length;
  const project = task.projectId ? projects.find((p) => p.id === task.projectId) : undefined;
  const reporter = task.reporterId ? getUserById(task.reporterId) : undefined;
  const triager = task.triagedById ? getUserById(task.triagedById) : undefined;
  const blocker = task.blockedByKey ? tasksByKey.get(task.blockedByKey) : undefined;
  const overdue = isTaskOverdue(task.dueDate, task.completed, task.status);
  const datesClash = !!task.startDate && !!task.dueDate && task.dueDate < task.startDate;
  const inSprintProject = !!task.projectId && task.issueType !== 'epic';

  const duePresets = [
    { label: 'Today', value: WORKSPACE_TODAY_ISO },
    { label: 'Tomorrow', value: addDaysIso(WORKSPACE_TODAY_ISO, 1) },
    { label: 'In 3 days', value: addDaysIso(WORKSPACE_TODAY_ISO, 3) },
    ...(sprintEndDate ? [{ label: 'End of sprint', value: sprintEndDate }] : []),
  ];
  const dateProps = { weekStartsOn, workingDays, holidayByDate, variant: 'property' as const, clearable: true };

  return (
    <aside aria-label={`${task.key ?? 'Task'} details`} className="flex w-[420px] shrink-0 flex-col border-l border-border bg-background">
      <div className="flex h-12 shrink-0 items-center gap-2 px-5">
        <TypeIcon type={task.issueType} />
        <span className="text-[13px] tabular-nums text-fg-3">{task.key ?? TYPE_TEXT[task.issueType ?? 'task']}</span>
        <div className="flex-1" />
        <Tooltip content="Close details" shortcut="Esc">
          <button
            type="button"
            onClick={onClose}
            aria-label="Close details"
            className="grid h-8 w-8 place-items-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <X className="h-4 w-4" />
          </button>
        </Tooltip>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-24">
        <GrowingText
          aria-label="Title"
          value={task.title}
          onChange={(e) => set({ title: e.target.value.replace(/\n/g, ' ') })}
          className="text-[17px] font-semibold leading-snug tracking-[-0.01em] text-foreground"
        />
        <GrowingText
          aria-label="Description"
          value={task.notes ?? ''}
          onChange={(e) => set({ notes: e.target.value })}
          placeholder="Add a description…"
          className="mt-1 text-sm leading-relaxed text-fg-2"
        />

        {blocker && (
          <button
            type="button"
            onClick={() => onOpenTask(blocker.id)}
            className="cal-tone-red mt-3 inline-flex h-7 items-center gap-1.5 rounded-md bg-[var(--ce-bg)] px-2 text-xs font-medium text-[var(--ce-text)] transition-colors duration-150 hover:bg-[var(--ce-bg-hover)] cursor-pointer"
          >
            <AlertCircle className="h-3.5 w-3.5" />
            Blocked by {task.blockedByKey}
          </button>
        )}

        <dl className="mt-5 grid grid-cols-[112px_minmax(0,1fr)] gap-x-3 gap-y-0.5">
          <Prop label="Status">
            <Select
              variant="property"
              value={task.status}
              onValueChange={(status) => set({ status })}
              options={STATUSES.map((s) => ({ value: s, label: STATUS_TEXT[s] }))}
              renderValue={(_, v) => <StatusBadge status={v} />}
              renderOption={(o) => <StatusBadge status={o.value} />}
              aria-label="Status"
            />
          </Prop>
          <Prop label="Priority">
            <Select
              variant="property"
              value={task.priority}
              onValueChange={(priority) => set({ priority })}
              options={PRIORITIES.map((p) => ({ value: p, label: PRIORITY_TEXT[p] }))}
              renderValue={(_, v) => <PriorityLabel priority={v} />}
              renderOption={(o) => <PriorityLabel priority={o.value} />}
              aria-label="Priority"
            />
          </Prop>
          <Prop label="Assignee">
            <Select
              variant="property"
              value={task.assigneeId}
              onValueChange={(assigneeId) => set({ assigneeId })}
              options={assigneeOptions}
              renderValue={(_, v) => <Person id={v} getUser={getUserById} />}
              renderOption={(o) => <Person id={o.value} getUser={getUserById} />}
              aria-label="Assignee"
            />
          </Prop>
          <Prop label="Due">
            <DatePicker
              {...dateProps}
              value={task.dueDate}
              onValueChange={(dueDate) => set({ dueDate })}
              presets={duePresets}
              placeholder="Add due date"
              labelClassName={overdue ? 'cal-tone-red font-medium text-[var(--ce-text)]' : undefined}
              aria-label="Due date"
            />
          </Prop>
          <Prop label="Start">
            <DatePicker {...dateProps} value={task.startDate ?? ''} onValueChange={(startDate) => set({ startDate })} placeholder="Add start date" aria-label="Start date" />
          </Prop>
          {datesClash && (
            <p className="cal-tone-red col-start-2 -mt-0.5 mb-1 flex items-center gap-1 text-xs text-[var(--ce-text)]">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              Due date is before the start date.
            </p>
          )}
          <Prop label="Project">
            <Select
              variant="property"
              value={task.projectId ?? '__none__'}
              onValueChange={(next) => set({ projectId: next === '__none__' ? undefined : next, sprintId: undefined, epicId: undefined })}
              options={projectOptions}
              renderValue={() =>
                project ? (
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: project.color }} />
                    <span className="truncate">{project.name}</span>
                  </span>
                ) : (
                  <span className="text-fg-3">Personal</span>
                )
              }
              aria-label="Project"
            />
          </Prop>
          {inSprintProject && (
            <>
              <Prop label="Sprint">
                <Select
                  variant="property"
                  value={task.sprintId ?? '__backlog__'}
                  onValueChange={(next) => set({ sprintId: next === '__backlog__' ? undefined : next })}
                  options={[
                    { value: '__backlog__', label: 'Backlog' },
                    ...sprints.map((s) => ({ value: s.id, label: s.status === 'active' ? `${s.name} · active` : s.name })),
                  ]}
                  aria-label="Sprint"
                />
              </Prop>
              <Prop label="Parent epic">
                <Select
                  variant="property"
                  value={task.epicId ?? '__none__'}
                  onValueChange={(next) => set({ epicId: next === '__none__' ? undefined : next })}
                  options={[{ value: '__none__', label: 'None' }, ...epics.map((ep) => ({ value: ep.id, label: ep.title }))]}
                  renderValue={(o, v) => <span className={cn('truncate', v === '__none__' && 'text-fg-3')}>{o?.label ?? 'None'}</span>}
                  aria-label="Parent epic"
                />
              </Prop>
            </>
          )}
          <Prop label="Type">
            <Select
              variant="property"
              value={task.issueType ?? 'task'}
              onValueChange={(issueType) => set({ issueType })}
              options={TYPES.map((t) => ({ value: t, label: TYPE_TEXT[t] }))}
              renderValue={(_, v) => <TypeLabel type={v} />}
              renderOption={(o) => <TypeLabel type={o.value} />}
              aria-label="Type"
            />
          </Prop>
          <Prop label="Estimate">
            <Select
              variant="property"
              value={task.storyPoints !== undefined ? String(task.storyPoints) : '__none__'}
              onValueChange={(next) => set({ storyPoints: next === '__none__' ? undefined : Number.parseInt(next, 10) })}
              options={[{ value: '__none__', label: 'None' }, ...POINTS.map((p) => ({ value: p, label: `${p} ${p === '1' ? 'point' : 'points'}` }))]}
              renderValue={(o, v) => <span className={cn('tabular-nums', v === '__none__' && 'text-fg-3')}>{o?.label}</span>}
              aria-label="Estimate"
            />
          </Prop>
          {reporter && (
            <Prop label="Reported by">
              <span className="flex min-w-0 items-center gap-2 text-[13px]">
                <Person id={reporter.id} getUser={getUserById} />
                {task.reportedAt && <span className="shrink-0 tabular-nums text-fg-3">· {task.reportedAt}</span>}
              </span>
            </Prop>
          )}
          {triager && (
            <Prop label={task.triageDecision === 'declined' ? 'Declined by' : task.triageDecision === 'duplicate' ? 'Duplicate per' : 'Accepted by'}>
              <span className="flex min-w-0 items-center gap-2 text-[13px]">
                <Person id={triager.id} getUser={getUserById} />
                {task.triagedAt && <span className="shrink-0 tabular-nums text-fg-3">· {task.triagedAt}</span>}
              </span>
            </Prop>
          )}
          {task.sourceModule !== 'tasks' && (
            <Prop label="Created from">
              <button
                type="button"
                onClick={() => navigateToEntity(task.sourceModule, task.sourceEntityId)}
                className="group/src -mx-2 inline-flex h-8 max-w-full items-center gap-1.5 rounded-md px-2 text-[13px] text-foreground transition-colors duration-150 hover:bg-hover cursor-pointer"
              >
                <span className="truncate underline decoration-border underline-offset-[3px] group-hover/src:decoration-current">{task.sourceLabel}</span>
                <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-fg-3" />
              </button>
            </Prop>
          )}
          {task.environment && (
            <Prop label="Environment">
              <span className="truncate text-[13px]">{task.environment}</span>
            </Prop>
          )}
        </dl>

        {task.stepsToReproduce && (
          <Section title="Steps to reproduce">
            <p className="whitespace-pre-wrap text-sm leading-relaxed text-fg-2">{task.stepsToReproduce}</p>
          </Section>
        )}

        <Section title="Subtasks" aside={subtasks.length ? `${doneCount} of ${subtasks.length}` : undefined}>
          {subtasks.length > 0 && (
            <div className="mb-1.5 h-1 overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-ok transition-[width] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none"
                style={{ width: `${(doneCount / subtasks.length) * 100}%` }}
              />
            </div>
          )}
          {subtasks.map((st) => (
            <div key={st.id} className="-mx-1 flex h-9 items-center gap-2 rounded-md px-1">
              <CompleteCheck checked={st.done} label={st.title} onToggle={() => toggleTaskSubtask(task.id, st.id)} />
              <span className={cn('min-w-0 truncate text-sm', st.done ? 'text-fg-3 line-through decoration-border' : 'text-foreground')}>{st.title}</span>
            </div>
          ))}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!subtask.trim()) return;
              addTaskSubtask(task.id, subtask.trim());
              setSubtask('');
            }}
            className="-mx-1 flex h-9 items-center gap-2 rounded-md px-1 text-fg-3 transition-colors duration-150 hover:bg-hover focus-within:bg-hover"
          >
            <span className="grid h-6 w-6 shrink-0 place-items-center">
              <Plus className="h-4 w-4" />
            </span>
            <input
              value={subtask}
              onChange={(e) => setSubtask(e.target.value)}
              placeholder="Add subtask"
              aria-label="Add subtask"
              className="min-w-0 flex-1 bg-transparent text-sm text-foreground placeholder:text-fg-3 focus:outline-none"
            />
          </form>
        </Section>

        <Section title="Activity" aside={(task.comments?.length ?? 0) > 0 ? `${task.comments?.length} ${task.comments?.length === 1 ? 'comment' : 'comments'}` : undefined}>
          <ol className="space-y-3">
            {(task.activityLog ?? []).map((entry) => (
              <li key={entry.id} className="flex items-center gap-2 text-[13px] text-fg-3">
                <UserAvatar user={getUserById(entry.actorId)} size="xs" />
                <span className="min-w-0 flex-1 truncate">{entry.text}</span>
                <span className="shrink-0 text-xs tabular-nums">{entry.timestamp}</span>
              </li>
            ))}
            {(task.comments ?? []).map((c) => {
              const author = getUserById(c.authorId);
              return (
                <li key={c.id} className="flex gap-2.5">
                  <UserAvatar user={author} size="xs" className="mt-0.5" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline gap-2">
                      <span className="truncate text-[13px] font-medium text-foreground">{author.name}</span>
                      <span className="shrink-0 text-xs tabular-nums text-fg-3">{c.timestamp}</span>
                    </div>
                    <p className="mt-0.5 text-sm leading-relaxed text-fg-2">{c.content}</p>
                  </div>
                </li>
              );
            })}
          </ol>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!comment.trim()) return;
              addTaskComment(task.id, comment.trim());
              setComment('');
            }}
            className="mt-4 flex items-end gap-2 rounded-lg px-3 py-2 shadow-[inset_0_0_0_1px_var(--border)] transition-shadow duration-150 focus-within:shadow-[inset_0_0_0_1px_var(--ring)]"
          >
            <GrowingText
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }
              }}
              placeholder="Leave a comment…"
              aria-label="Comment"
              className="mx-0 w-full px-0 text-sm text-foreground hover:bg-transparent focus:bg-transparent"
            />
            <button
              type="submit"
              disabled={!comment.trim()}
              aria-label="Post comment"
              className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground transition-[opacity,transform] duration-150 active:scale-[0.94] disabled:bg-muted disabled:text-fg-3 cursor-pointer disabled:cursor-default"
            >
              <ArrowUp className="h-4 w-4" />
            </button>
          </form>
        </Section>
      </div>
    </aside>
  );
};

const Person: React.FC<{ id: string; getUser: (id: string) => import('../../types/achilles').UserProfile }> = ({ id, getUser }) => {
  const user = getUser(id);
  return (
    <span className="flex min-w-0 items-center gap-2">
      <UserAvatar user={user} size="xs" />
      <span className="truncate">{user.name}</span>
    </span>
  );
};

const TypeLabel: React.FC<{ type: TaskIssueType }> = ({ type }) => (
  <span className="flex items-center gap-2">
    <TypeIcon type={type} />
    {TYPE_TEXT[type]}
  </span>
);
