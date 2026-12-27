import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, ArrowUp, ArrowUpRight, Plus, X } from 'lucide-react';
import { Button } from '../../components/ui/button';
import type { CalendarHolidayMarker } from '../../components/ui/calendar';
import { CompleteCheck } from '../../components/ui/CompleteCheck';
import { DatePicker } from '../../components/ui/date-picker';
import { Select, type SelectOption } from '../../components/ui/select';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { cn } from '../../lib/cn';
import { WORKSPACE_TODAY_ISO, addDaysIso, isTaskOverdue } from '../../lib/taskDates';
import { isEnterToSend } from '../../lib/enterToSend';
import { canDeleteOrCreateTeam } from '../../lib/permissions';
import { useAchilles } from '../../store/AchillesContext';
import type { TaskIssueType, TaskItem, TaskPriority, TaskSprint, TaskStatus } from '../../types/achilles';
import { PhoneTaskPage } from './PhoneTaskPage';
import { useTaskDraft } from './taskDrafts';
import { useWorkTeams } from './workTeams/useWorkTeams';
import { CreateWorkTeamDialog } from './workTeams/ui/CreateWorkTeamDialog';
import type { ContextKey } from './workTeams/contract';
import { GrowingText, Person, Prop, Section } from './taskDetailParts';
import {
  PriorityIcon,
  PriorityLabel,
  PRIORITY_TEXT,
  STATUS_TEXT,
  STATUS_TONE_CLASS,
  StatusBadge,
  StatusIcon,
  TYPE_TEXT,
  TypeIcon,
} from './taskVisuals';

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
  /** On a phone the task is a full page over the list; `back` names where ‹ returns to. */
  phone?: { back: string };
}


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
  phone,
}) => {
  const { currentUser, updateTask, toggleTaskSubtask, addTaskSubtask, addTaskComment, navigateToEntity, getUserById, projects, teams, showToast } = useAchilles();
  const workTeams = useWorkTeams();
  const [newTeamOpen, setNewTeamOpen] = useState(false);
  const canCreateTeam = workTeams.enabled && canDeleteOrCreateTeam(currentUser);
  const [subtask, setSubtask] = useTaskDraft(task.id, 'subtask');
  const [comment, setComment] = useTaskDraft(task.id, 'comment');
  const commentCount = task.comments?.length ?? 0;
  const lastComment = useRef<HTMLLIElement>(null);
  const announcer = useRef<HTMLParagraphElement>(null);
  const postedFrom = useRef<number | null>(null);
  // Once the store took the comment, not on submit: it refuses one without permission, and the text must stay.
  useEffect(() => {
    if (postedFrom.current === null || commentCount <= postedFrom.current) return;
    postedFrom.current = null;
    setComment('');
    if (announcer.current) announcer.current.textContent = `Comment posted. ${commentCount} in all.`;
    // A frame later, when the emptied comment box has its height back.
    const frame = requestAnimationFrame(() => {
      const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      lastComment.current?.scrollIntoView({ block: 'nearest', behavior: still ? 'auto' : 'smooth' });
    });
    return () => cancelAnimationFrame(frame);
  }, [commentCount]);
  const set = (patch: Partial<Omit<TaskItem, 'id'>>) => updateTask(task.id, patch);

  // Esc closes the side panel, unless the key belongs to a field, a menu or a dialog that handles it first.
  const isPage = !!phone;
  useEffect(() => {
    if (isPage) return;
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
  }, [onClose, isPage]);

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
  // On a phone the four properties people change most sit up top as chips, a thumb's reach from the title.
  const chip = phone
    ? 'mx-0 h-10 rounded-full bg-muted px-3 text-[14px] font-medium transition-[transform,background-color] active:scale-[0.96] data-[popup-open]:bg-hover'
    : undefined;

  const statusField = (
    <Select
      variant="property"
      className={cn(chip, phone && [STATUS_TONE_CLASS[task.status], 'bg-(--ce-bg) text-(--ce-text)'])}
      value={task.status}
      onValueChange={(status) => set({ status })}
      options={STATUSES.map((s) => ({ value: s, label: STATUS_TEXT[s] }))}
      renderValue={(_, v) => (phone ? <ChipLabel icon={<StatusIcon status={v} className="h-4 w-4" />} text={STATUS_TEXT[v]} /> : <StatusBadge status={v} />)}
      renderOption={(o) => <StatusBadge status={o.value} />}
      aria-label="Status"
    />
  );
  const priorityField = (
    <Select
      variant="property"
      className={chip}
      value={task.priority}
      onValueChange={(priority) => set({ priority })}
      options={PRIORITIES.map((p) => ({ value: p, label: PRIORITY_TEXT[p] }))}
      renderValue={(_, v) => (phone ? <ChipLabel icon={<PriorityIcon priority={v} className="h-4 w-4" />} text={PRIORITY_TEXT[v]} /> : <PriorityLabel priority={v} />)}
      renderOption={(o) => <PriorityLabel priority={o.value} />}
      aria-label="Priority"
    />
  );
  const assigneeSelectOptions = assigneeOptions.some((o) => o.value === '__unassigned__')
    ? assigneeOptions
    : [{ value: '__unassigned__', label: 'Unassigned' }, ...assigneeOptions];
  const assigneeField = (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      <Select
        variant="property"
        className={chip}
        value={task.assigneeId ?? '__unassigned__'}
        onValueChange={(assigneeId) => set({ assigneeId: assigneeId === '__unassigned__' ? null : assigneeId })}
        options={assigneeSelectOptions}
        renderValue={(_, v) => <Person id={v} getUser={getUserById} />}
        renderOption={(o) => <Person id={o.value} getUser={getUserById} />}
        aria-label="Assignee"
      />
      {!task.assigneeId && (
        <Button type="button" variant="outline" size="sm" onClick={() => set({ assigneeId: currentUser.id })} className="h-7 px-2 text-xs">
          Assign to me
        </Button>
      )}
    </div>
  );
  const dueField = (
    <DatePicker
      {...dateProps}
      className={cn(chip, phone && overdue && 'cal-tone-red bg-(--ce-bg)')}
      icon={!!phone}
      value={task.dueDate}
      onValueChange={(dueDate) => set({ dueDate })}
      presets={duePresets}
      placeholder={phone ? 'Due date' : 'Add due date'}
      labelClassName={overdue ? 'cal-tone-red font-medium text-[var(--ce-text)]' : undefined}
      aria-label="Due date"
    />
  );

  const commentForm = (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!comment.trim()) return;
        postedFrom.current = commentCount;
        addTaskComment(task.id, comment.trim());
      }}
      className={cn(
        'flex items-end gap-2 px-3 py-2 transition-shadow duration-150',
        phone
          ? 'rounded-[26px] bg-background/90 py-1.5 pl-4 pr-1.5 shadow-(--float-shadow-sm) backdrop-blur-xl'
          : 'mt-4 rounded-lg shadow-[inset_0_0_0_1px_var(--border)] focus-within:shadow-[inset_0_0_0_1px_var(--ring)]'
      )}
    >
      <GrowingText
        value={comment}
        onChange={(e) => setComment(e.target.value)}
        onKeyDown={(e) => {
          if (isEnterToSend(e)) {
            e.preventDefault();
            e.currentTarget.form?.requestSubmit();
          }
        }}
        placeholder="Leave a comment…"
        aria-label="Comment"
        className={cn(
          'mx-0 w-full px-0 text-sm text-foreground hover:bg-transparent focus:bg-transparent',
          phone && 'max-h-[min(8rem,30dvh)] self-center overflow-y-auto overscroll-contain text-base'
        )}
      />
      <button
        type="submit"
        disabled={!comment.trim()}
        aria-label="Post comment"
        className={cn(
          'grid shrink-0 place-items-center rounded-full bg-primary text-primary-foreground transition-[opacity,transform] duration-150 active:scale-[0.94] disabled:bg-muted disabled:text-fg-3 cursor-pointer disabled:cursor-default',
          phone ? 'h-10 w-10' : 'h-7 w-7'
        )}
      >
        <ArrowUp className="h-4 w-4" />
      </button>
    </form>
  );

  const header = (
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
  );

  const body = (
    <>
      {!phone && header}
      <div className={cn('min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-5', phone ? 'pb-[calc(var(--composer-height,88px)+32px)]' : 'pb-24')}>
        {phone && (
          <div className="mb-1 flex min-w-0 items-center gap-1.5 text-[13px] tabular-nums text-fg-3">
            <TypeIcon type={task.issueType} />
            <span className="shrink-0">{task.key ?? TYPE_TEXT[task.issueType ?? 'task']}</span>
            {project && (
              <>
                <span aria-hidden="true">·</span>
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: project.color }} />
                <span className="truncate">{project.name}</span>
              </>
            )}
          </div>
        )}
        <GrowingText
          aria-label="Title"
          value={task.title}
          onChange={(e) => set({ title: e.target.value.replace(/\n/g, ' ') })}
          className={cn('font-semibold tracking-[-0.01em] text-foreground', phone ? 'text-[22px]! leading-tight' : 'text-[17px] leading-snug')}
        />
        <GrowingText
          aria-label="Description"
          value={task.notes ?? ''}
          onChange={(e) => set({ notes: e.target.value })}
          placeholder="Add a description…"
          className={cn('mt-1 leading-relaxed text-fg-2', phone ? 'text-base' : 'text-sm')}
        />

        {blocker && (
          <button
            type="button"
            onClick={() => onOpenTask(blocker.id)}
            className="cal-tone-red mt-3 inline-flex h-7 max-md:h-10 max-md:px-3 items-center gap-1.5 rounded-md bg-[var(--ce-bg)] px-2 text-xs font-medium text-[var(--ce-text)] transition-colors duration-150 hover:bg-[var(--ce-bg-hover)] cursor-pointer"
          >
            <AlertCircle className="h-3.5 w-3.5" />
            Blocked by {task.blockedByKey}
          </button>
        )}

        {phone && (
          <div className="mt-4 flex flex-wrap gap-1.5">
            {statusField}
            {priorityField}
            {dueField}
            {assigneeField}
          </div>
        )}

        <dl className="mt-5 grid grid-cols-[112px_minmax(0,1fr)] gap-x-3 gap-y-0.5">
          {!phone && (
            <>
              <Prop label="Status">{statusField}</Prop>
              <Prop label="Priority">{priorityField}</Prop>
              <Prop label="Assignee">{assigneeField}</Prop>
              <Prop label="Due">{dueField}</Prop>
            </>
          )}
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
          {workTeams.enabled && (
            <Prop label="Team">
              <div className="flex min-w-0 items-center gap-1">
                <Select
                  variant="property"
                  value={task.teamId ?? '__none__'}
                  onValueChange={(next) => {
                    const problem = workTeams.assign(task.id, next === '__none__' ? null : next);
                    if (problem) showToast('Team not updated', problem, 'info');
                  }}
                  options={[
                    { value: '__none__', label: 'No team' },
                    ...[...teams]
                      .sort((a, b) => a.name.localeCompare(b.name))
                      .map((t) => ({ value: t.id, label: t.name })),
                  ]}
                  renderValue={(o, v) => <span className={cn('truncate', v === '__none__' && 'text-fg-3')}>{o?.label ?? 'No team'}</span>}
                  aria-label="Team"
                />
                {canCreateTeam && (
                  <Tooltip content="New team">
                    <button
                      type="button"
                      aria-label="Create new team"
                      onClick={() => setNewTeamOpen(true)}
                      className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-fg-3 transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </Tooltip>
                )}
              </div>
            </Prop>
          )}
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
            <p className="whitespace-pre-wrap wrap-anywhere text-sm leading-relaxed text-fg-2">{task.stepsToReproduce}</p>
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
            <div key={st.id} className="-mx-1 flex h-9 max-md:h-11 items-center gap-2 rounded-md px-1">
              <CompleteCheck checked={st.done} label={st.title} onToggle={() => toggleTaskSubtask(task.id, st.id)} className="max-md:-mx-2 max-md:h-10 max-md:w-10" />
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
            className="-mx-1 flex h-9 max-md:h-11 items-center gap-2 rounded-md px-1 text-fg-3 transition-colors duration-150 hover:bg-hover focus-within:bg-hover"
          >
            <span className="grid h-6 w-6 shrink-0 place-items-center">
              <Plus className="h-4 w-4" />
            </span>
            <input
              value={subtask}
              onChange={(e) => setSubtask(e.target.value)}
              placeholder="Add subtask"
              aria-label="Add subtask"
              className="min-w-0 flex-1 bg-transparent text-sm max-md:text-base text-foreground placeholder:text-fg-3 focus:outline-none"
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
            {(task.comments ?? []).map((c, i, all) => {
              const author = getUserById(c.authorId);
              return (
                <li key={c.id} ref={i === all.length - 1 ? lastComment : undefined} className="flex scroll-mb-[calc(var(--composer-height,0px)+24px)] gap-2.5">
                  <UserAvatar user={author} size="xs" className="mt-0.5" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline gap-2">
                      <span className="truncate text-[13px] font-medium text-foreground">{author.name}</span>
                      <span className="shrink-0 text-xs tabular-nums text-fg-3">{c.timestamp}</span>
                    </div>
                    <p className="mt-0.5 wrap-anywhere text-sm leading-relaxed text-fg-2">{c.content}</p>
                  </div>
                </li>
              );
            })}
          </ol>
          {!phone && commentForm}
          <p ref={announcer} role="status" className="sr-only" />
        </Section>
      </div>
      {canCreateTeam && (
        <CreateWorkTeamDialog
          open={newTeamOpen}
          onOpenChange={setNewTeamOpen}
          defaultContext={task.projectId ? (`project:${task.projectId}` as ContextKey) : null}
          workTeams={workTeams}
          assignTask={{ id: task.id, key: task.key, title: task.title, assigneeId: task.assigneeId }}
        />
      )}
    </>
  );

  const label = `${task.key ?? 'Task'} details`;
  if (phone) {
    return (
      <PhoneTaskPage label={label} back={phone.back} onClose={onClose} footer={commentForm}>
        {body}
      </PhoneTaskPage>
    );
  }

  return (
    <aside aria-label={label} className="flex w-[420px] shrink-0 flex-col border-l border-border bg-background">
      {body}
    </aside>
  );
};

const TypeLabel: React.FC<{ type: TaskIssueType }> = ({ type }) => (
  <span className="flex items-center gap-2">
    <TypeIcon type={type} />
    {TYPE_TEXT[type]}
  </span>
);

const ChipLabel: React.FC<{ icon: React.ReactNode; text: string }> = ({ icon, text }) => (
  <span className="flex items-center gap-1.5">
    {icon}
    {text}
  </span>
);
