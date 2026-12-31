import React, { useRef, useState } from 'react';
import { ListChecks, MoreHorizontal } from 'lucide-react';
import { toast } from 'sonner';
import { CompleteCheck } from '../../components/ui/CompleteCheck';
import { MenuContent, MenuGroup, MenuLabel, MenuRadioGroup, MenuRadioItem, MenuRoot, MenuTrigger } from '../../components/ui/menu';
import { cn } from '../../lib/cn';
import { addDaysIso, compareByDueDate, diffDaysFromToday, formatTaskDueDate, isTaskOverdue, WORKSPACE_TODAY_ISO } from '../../lib/taskDates';
import type { TaskItem, TaskProject } from '../../types/achilles';
import { PhoneSwipeRow } from './PhoneSwipeRow';
import { PRIORITY_TEXT, PriorityIcon, STATUS_TEXT } from './taskVisuals';

export type PhoneTaskGrouping = 'due' | 'status' | 'project' | 'assignee';

const GROUPING_KEY = 'achilles.tasks.phoneGrouping';
const GROUPINGS: PhoneTaskGrouping[] = ['due', 'status', 'project', 'assignee'];

/** The phone list's grouping, remembered on this device. */
export const usePhoneTaskGrouping = () => {
  const [grouping, setGrouping] = useState<PhoneTaskGrouping>(() => {
    try {
      const saved = localStorage.getItem(GROUPING_KEY);
      return GROUPINGS.includes(saved as PhoneTaskGrouping) ? (saved as PhoneTaskGrouping) : 'due';
    } catch {
      return 'due';
    }
  });
  const set = (next: PhoneTaskGrouping) => {
    setGrouping(next);
    try {
      localStorage.setItem(GROUPING_KEY, next);
    } catch {
      // Private mode: the choice lasts for this visit only.
    }
  };
  return [grouping, set] as const;
};

/** The ⋯ menu in the phone header. Group by Status is the phone's Board. */
const GROUP_NAME: Record<PhoneTaskGrouping, string> = { due: 'Due date', status: 'Status', project: 'Project', assignee: 'Assignee' };

export const PhoneTaskGroupMenu: React.FC<{ value: PhoneTaskGrouping; onChange: (v: PhoneTaskGrouping) => void; groups?: PhoneTaskGrouping[] }> = ({
  value,
  onChange,
  groups = ['due', 'status', 'project'],
}) => {
  const [open, setOpen] = useState(false);
  return (
  <MenuRoot open={open} onOpenChange={setOpen}>
    <MenuTrigger
      aria-label="View options"
      className="h-10 w-10 -mx-1 shrink-0 grid place-items-center rounded-full text-muted-foreground transition-[transform,background-color] duration-150 active:scale-[0.92] active:bg-accent outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer"
    >
      <MoreHorizontal className="h-4 w-4" />
    </MenuTrigger>
    <MenuContent side="bottom" align="end" className="min-w-48">
      <MenuGroup>
        <MenuLabel>Group by</MenuLabel>
        <MenuRadioGroup
          value={value}
          onValueChange={(v: string) => {
            onChange(v as PhoneTaskGrouping);
            setOpen(false);
          }}
        >
          {groups.map((g) => (
            <MenuRadioItem key={g} value={g}>
              {GROUP_NAME[g]}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuGroup>
    </MenuContent>
  </MenuRoot>
  );
};

type DueGroup = 'overdue' | 'today' | 'tomorrow' | 'week' | 'later' | 'none' | 'earlier';
const DUE_LABEL: Record<DueGroup, string> = {
  overdue: 'Overdue',
  today: 'Today',
  tomorrow: 'Tomorrow',
  week: 'Next 7 days',
  later: 'Later',
  none: 'No due date',
  earlier: 'Earlier',
};
const DUE_ORDER: DueGroup[] = ['overdue', 'today', 'tomorrow', 'week', 'later', 'none', 'earlier'];
const STATUS_GROUPS: TaskItem['status'][] = ['in_review', 'in_progress', 'todo', 'backlog', 'done'];

const dueGroupOf = (t: TaskItem): DueGroup => {
  const diff = diffDaysFromToday(t.dueDate);
  if (diff === null) return 'none';
  if (isTaskOverdue(t.dueDate, t.completed, t.status)) return 'overdue';
  // Past its date and not overdue: done, as in Completed.
  if (diff < 0) return 'earlier';
  if (diff === 0) return 'today';
  if (diff === 1) return 'tomorrow';
  if (diff <= 7) return 'week';
  return 'later';
};

export interface Group {
  id: string;
  label: string;
  tasks: TaskItem[];
  tone?: 'danger';
}

/** Shared with the desktop table, so both group work the same way. */
export const groupTasks = (
  unsorted: TaskItem[],
  by: PhoneTaskGrouping,
  projects: TaskProject[],
  people: readonly { id: string; name: string }[] = [],
): Group[] => {
  const tasks = [...unsorted].sort(compareByDueDate);
  if (by === 'assignee') {
    const groups: Group[] = [...people]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((p) => ({ id: p.id, label: p.name, tasks: tasks.filter((t) => t.assigneeId === p.id) }));
    const known = new Set(people.map((p) => p.id));
    groups.push({ id: '__unassigned__', label: 'Unassigned', tasks: tasks.filter((t) => !t.assigneeId || !known.has(t.assigneeId)) });
    return groups;
  }
  if (by === 'status') {
    return STATUS_GROUPS.map((s) => ({ id: s, label: STATUS_TEXT[s], tasks: tasks.filter((t) => t.status === s) }));
  }
  if (by === 'project') {
    const groups: Group[] = projects.map((p) => ({ id: p.id, label: p.name, tasks: tasks.filter((t) => t.projectId === p.id) }));
    groups.push({ id: '__none__', label: 'No project', tasks: tasks.filter((t) => !t.projectId) });
    return groups;
  }
  return DUE_ORDER.map((g) => ({
    id: g,
    label: DUE_LABEL[g],
    // Earlier reads backwards, latest first.
    tasks: (g === 'earlier' ? [...tasks].reverse() : tasks).filter((t) => dueGroupOf(t) === g),
    tone: g === 'overdue' ? 'danger' : undefined,
  }));
};

export interface PhoneTaskListProps {
  tasks: TaskItem[];
  projects: TaskProject[];
  grouping: PhoneTaskGrouping;
  /** Names for grouping by assignee. */
  people?: readonly { id: string; name: string }[];
  onOpen: (id: string) => void;
  /** Returns false when the store refused the change, which tells the user why itself. */
  onUpdate: (id: string, patch: Partial<Omit<TaskItem, 'id'>>) => boolean;
  empty: React.ReactNode;
}

/**
 * My tasks on a phone: one column of rows grouped by when they are due (or status, or project),
 * instead of the desktop table that cut titles off. Tap the circle or swipe right to complete,
 * swipe left to move to tomorrow; both offer Undo.
 */
export const PhoneTaskList: React.FC<PhoneTaskListProps> = ({ tasks, projects, grouping, people, onOpen, onUpdate, empty }) => {
  // Rows just tapped stay a moment with their check changed, so the tap is seen before they go.
  const [finishing, setFinishing] = useState<Set<string>>(new Set());
  const busy = useRef(new Set<string>());
  const projectById = new Map(projects.map((p) => [p.id, p]));

  const change = (t: TaskItem, patch: Partial<Omit<TaskItem, 'id'>>, undo: Partial<Omit<TaskItem, 'id'>>, message: string) => {
    if (!onUpdate(t.id, patch)) return;
    toast(message, { action: { label: 'Undo', onClick: () => onUpdate(t.id, undo) } });
  };
  const toggle = (t: TaskItem) =>
    change(
      t,
      { status: t.completed ? 'todo' : 'done' },
      { status: t.status, completed: t.completed },
      `${t.completed ? 'Reopened' : 'Completed'} ${t.key ?? t.title}`
    );
  const tapCheck = (t: TaskItem) => {
    // A second tap within the moment would undo the first.
    if (busy.current.has(t.id)) return;
    busy.current.add(t.id);
    setFinishing(new Set(busy.current));
    window.setTimeout(() => {
      busy.current.delete(t.id);
      setFinishing(new Set(busy.current));
      toggle(t);
    }, 380);
  };
  const tomorrow = addDaysIso(WORKSPACE_TODAY_ISO, 1);
  const toTomorrow = (t: TaskItem) => {
    // A task cannot be due before it starts, so a later start moves along.
    const startsLater = (diffDaysFromToday(t.startDate) ?? 0) > 1;
    change(
      t,
      startsLater ? { startDate: tomorrow, dueDate: tomorrow } : { dueDate: tomorrow },
      startsLater ? { startDate: t.startDate, dueDate: t.dueDate } : { dueDate: t.dueDate },
      `Moved ${t.key ?? t.title} to tomorrow`
    );
  };

  const groups = groupTasks(tasks, grouping, projects, people).filter((g) => g.tasks.length > 0);
  // Today's list grouped by date is a single "Today" group: the page title already says it.
  const headed = !(grouping === 'due' && groups.length === 1 && groups[0].id === 'today');
  if (groups.length === 0) {
    return (
      <div className="flex flex-col items-center gap-3 px-6 py-16 text-center text-sm text-muted-foreground">
        <ListChecks className="h-6 w-6 text-fg-3" aria-hidden="true" />
        {empty}
      </div>
    );
  }

  return (
    <div className="-mx-4">
      {groups.map((g) => (
        <section key={g.id} aria-label={g.label} className="pb-2">
          <h2 className={cn(!headed && 'sr-only', 'flex items-center gap-1.5 px-4 pt-3 pb-1 text-[13px] font-semibold', g.tone === 'danger' ? 'cal-tone-red text-(--ce-text)' : 'text-muted-foreground')}>
            {g.label}
            <span className="font-medium text-fg-3 tabular-nums">{g.tasks.length}</span>
          </h2>
          <ul>
            {g.tasks.map((t, i) => {
              const done = t.completed !== finishing.has(t.id);
              const project = t.projectId ? projectById.get(t.projectId) : undefined;
              const subDone = t.subtasks?.filter((s) => s.done).length ?? 0;
              const showDue = grouping !== 'due' || !['today', 'tomorrow', 'none'].includes(g.id);
              const overdue = isTaskOverdue(t.dueDate, t.completed, t.status);
              return (
                <li key={t.id}>
                  <PhoneSwipeRow
                    onComplete={() => busy.current.has(t.id) || toggle(t)}
                    onSnooze={t.completed || diffDaysFromToday(t.dueDate) === 1 ? undefined : () => toTomorrow(t)}
                    completeLabel={t.completed ? 'Reopen' : 'Done'}
                    snoozeLabel="Tomorrow"
                  >
                    <div className="relative flex items-start gap-3 px-4 py-2.5 transition-colors duration-150 has-[[data-open-task]:active]:bg-accent">
                      {i > 0 && <span aria-hidden="true" className="absolute top-0 right-0 left-[52px] h-px bg-border" />}
                      <CompleteCheck checked={done} label={t.title} onToggle={() => tapCheck(t)} className="relative z-10 -my-[7px] -mr-1.5 -ml-3 h-10 w-10" />
                      <div className="min-w-0 flex-1">
                        {/* The title is the button; its ::after makes the whole row open the task. */}
                        <button
                          type="button"
                          data-open-task
                          onClick={() => onOpen(t.id)}
                          className="block w-full text-left outline-none cursor-pointer after:absolute after:inset-0 after:content-[''] focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
                        >
                          <span
                            className={cn(
                              'line-clamp-2 text-[15px] leading-snug transition-colors duration-200',
                              done ? 'text-fg-3 line-through decoration-border' : 'text-foreground'
                            )}
                          >
                            {t.title}
                          </span>
                        </button>
                        <p className="mt-1 flex items-center gap-1.5 overflow-hidden whitespace-nowrap text-[12.5px] text-fg-3">
                          <PriorityIcon priority={t.priority} className="h-3.5 w-3.5" />
                          <span className="sr-only">{PRIORITY_TEXT[t.priority]} priority</span>
                          {t.key && <span>{t.key}</span>}
                          {project && (
                            <>
                              <span aria-hidden="true" className="h-0.5 w-0.5 shrink-0 rounded-full bg-fg-3" />
                              <span className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ backgroundColor: project.color }} />
                              <span className="truncate">{project.name}</span>
                            </>
                          )}
                          {t.subtasks && t.subtasks.length > 0 && (
                            <>
                              <span aria-hidden="true" className="h-0.5 w-0.5 shrink-0 rounded-full bg-fg-3" />
                              <span className="tabular-nums">
                                {subDone}/{t.subtasks.length}
                                <span className="sr-only"> subtasks done</span>
                              </span>
                            </>
                          )}
                        </p>
                      </div>
                      {showDue && (
                        <span className={cn('shrink-0 pt-0.5 text-[12.5px]', overdue ? 'cal-tone-red text-(--ce-text)' : 'text-fg-3')}>
                          {formatTaskDueDate(t.dueDate, { completed: t.completed, status: t.status })}
                        </span>
                      )}
                    </div>
                  </PhoneSwipeRow>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
};
