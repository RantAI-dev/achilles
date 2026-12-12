import React, { useState } from 'react';
import { ListChecks, MoreHorizontal } from 'lucide-react';
import { toast } from 'sonner';
import { CompleteCheck } from '../../components/ui/CompleteCheck';
import { MenuContent, MenuGroup, MenuLabel, MenuRadioGroup, MenuRadioItem, MenuRoot, MenuTrigger } from '../../components/ui/menu';
import { cn } from '../../lib/cn';
import { addDaysIso, diffDaysFromToday, formatTaskDueDate, isTaskOverdue, WORKSPACE_TODAY_ISO } from '../../lib/taskDates';
import type { TaskItem, TaskProject } from '../../types/achilles';
import { PhoneSwipeRow } from './PhoneSwipeRow';
import { PriorityIcon, STATUS_TEXT } from './taskVisuals';

export type PhoneTaskGrouping = 'due' | 'status' | 'project';

const GROUPING_KEY = 'achilles.tasks.phoneGrouping';
const GROUPINGS: PhoneTaskGrouping[] = ['due', 'status', 'project'];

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
export const PhoneTaskGroupMenu: React.FC<{ value: PhoneTaskGrouping; onChange: (v: PhoneTaskGrouping) => void }> = ({ value, onChange }) => {
  const [open, setOpen] = useState(false);
  return (
  <MenuRoot open={open} onOpenChange={setOpen}>
    <MenuTrigger
      aria-label="View options"
      className="h-8 w-8 shrink-0 grid place-items-center rounded-full text-muted-foreground transition-[transform,background-color] duration-150 active:scale-[0.92] active:bg-accent outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer"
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
          <MenuRadioItem value="due">Due date</MenuRadioItem>
          <MenuRadioItem value="status">Status</MenuRadioItem>
          <MenuRadioItem value="project">Project</MenuRadioItem>
        </MenuRadioGroup>
      </MenuGroup>
    </MenuContent>
  </MenuRoot>
  );
};

type DueGroup = 'overdue' | 'today' | 'tomorrow' | 'week' | 'later' | 'none';
const DUE_LABEL: Record<DueGroup, string> = {
  overdue: 'Overdue',
  today: 'Today',
  tomorrow: 'Tomorrow',
  week: 'This week',
  later: 'Later',
  none: 'No due date',
};
const DUE_ORDER: DueGroup[] = ['overdue', 'today', 'tomorrow', 'week', 'later', 'none'];
const STATUS_GROUPS: TaskItem['status'][] = ['in_review', 'in_progress', 'todo', 'backlog', 'done'];

export const dueGroupOf = (t: TaskItem): DueGroup => {
  const diff = diffDaysFromToday(t.dueDate);
  if (diff === null) return 'none';
  if (isTaskOverdue(t.dueDate, t.completed, t.status)) return 'overdue';
  if (diff <= 0) return 'today';
  if (diff === 1) return 'tomorrow';
  if (diff < 7) return 'week';
  return 'later';
};

interface Group {
  id: string;
  label: string;
  tasks: TaskItem[];
  tone?: 'danger';
}

const groupTasks = (tasks: TaskItem[], by: PhoneTaskGrouping, projects: TaskProject[]): Group[] => {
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
    tasks: tasks.filter((t) => dueGroupOf(t) === g),
    tone: g === 'overdue' ? 'danger' : undefined,
  }));
};

export interface PhoneTaskListProps {
  tasks: TaskItem[];
  projects: TaskProject[];
  grouping: PhoneTaskGrouping;
  onOpen: (id: string) => void;
  onToggle: (id: string) => void;
  onMoveDue: (id: string, dueDate: string) => void;
  empty: React.ReactNode;
}

/**
 * My tasks on a phone: one column of rows grouped by when they are due (or status, or project),
 * instead of the desktop table that cut titles off. Tap the circle or swipe right to complete,
 * swipe left to move to tomorrow; both offer Undo.
 */
export const PhoneTaskList: React.FC<PhoneTaskListProps> = ({ tasks, projects, grouping, onOpen, onToggle, onMoveDue, empty }) => {
  // Rows just completed stay a moment with their check filled, so the tap is seen before they go.
  const [finishing, setFinishing] = useState<Set<string>>(new Set());
  const projectById = new Map(projects.map((p) => [p.id, p]));

  const complete = (t: TaskItem) => {
    setFinishing((s) => new Set(s).add(t.id));
    window.setTimeout(() => {
      onToggle(t.id);
      setFinishing((s) => {
        const next = new Set(s);
        next.delete(t.id);
        return next;
      });
      toast(`Completed ${t.key ?? t.title}`, { action: { label: 'Undo', onClick: () => onToggle(t.id) } });
    }, 380);
  };
  const toTomorrow = (t: TaskItem) => {
    const before = t.dueDate;
    onMoveDue(t.id, addDaysIso(WORKSPACE_TODAY_ISO, 1));
    toast(`Moved ${t.key ?? t.title} to tomorrow`, { action: { label: 'Undo', onClick: () => onMoveDue(t.id, before) } });
  };

  const groups = groupTasks(tasks, grouping, projects).filter((g) => g.tasks.length > 0);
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
              const done = t.completed || finishing.has(t.id);
              const project = t.projectId ? projectById.get(t.projectId) : undefined;
              const subDone = t.subtasks?.filter((s) => s.done).length ?? 0;
              const showDue = grouping !== 'due' || g.id === 'week' || g.id === 'later';
              const overdue = isTaskOverdue(t.dueDate, t.completed, t.status);
              return (
                <li key={t.id}>
                  <PhoneSwipeRow
                    onComplete={() => complete(t)}
                    onSnooze={() => toTomorrow(t)}
                    completeLabel={t.completed ? 'Reopen' : 'Done'}
                    snoozeLabel="Tomorrow"
                  >
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => onOpen(t.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') onOpen(t.id);
                      }}
                      className="relative flex items-start gap-3 px-4 py-2.5 outline-none transition-colors duration-150 active:bg-accent focus-visible:bg-accent cursor-pointer"
                    >
                      {i > 0 && <span aria-hidden="true" className="absolute top-0 right-0 left-[52px] h-px bg-border" />}
                      <CompleteCheck checked={done} label={t.title} onToggle={() => (t.completed ? onToggle(t.id) : complete(t))} className="-mt-px h-7 w-7 -ml-1.5" />
                      <div className="min-w-0 flex-1">
                        <p
                          className={cn(
                            'line-clamp-2 text-[15px] leading-snug transition-colors duration-200',
                            done ? 'text-fg-3 line-through decoration-border' : 'text-foreground'
                          )}
                        >
                          {t.title}
                        </p>
                        <p className="mt-1 flex items-center gap-1.5 overflow-hidden whitespace-nowrap text-[12.5px] text-fg-3">
                          <PriorityIcon priority={t.priority} className="h-3.5 w-3.5" />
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
