import React, { useState } from 'react';
import { ChevronRight, Play, Plus } from 'lucide-react';
import { Button } from '../../components/ui/button';
import type { DataColumn } from '../../components/ui/data-table';
import { Select, type SelectOption } from '../../components/ui/select';
import { cn } from '../../lib/cn';
import { formatDateRange } from '../../lib/taskDates';
import type { TaskItem, TaskProject, TaskSprint, UserProfile } from '../../types/achilles';
import { TaskListTable } from './TaskListTable';
import { ptsText } from './taskVisuals';

const points = (items: TaskItem[]) => items.reduce((sum, t) => sum + (t.storyPoints ?? 0), 0);

/** A soft progress line in the success colour. */
const Progress: React.FC<{ pct: number; className?: string }> = ({ pct, className }) => (
  <span className={cn('block h-1 overflow-hidden rounded-full bg-brand-soft-2', className)} aria-hidden="true">
    <span className="block h-full rounded-full bg-ok transition-[width] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)]" style={{ width: `${pct}%` }} />
  </span>
);

/** One quiet line above the board: the active sprint, its dates and goal, points done, Complete. */
export const SprintBar: React.FC<{
  sprint: TaskSprint | null;
  stats: { donePts: number; totalPts: number; pct: number };
  onComplete: (id: string) => void;
  onOpenBacklog: () => void;
}> = ({ sprint, stats, onComplete, onOpenBacklog }) => {
  if (!sprint)
    return (
      <div className="flex h-10 items-center gap-3 text-[13px]">
        <span className="text-fg-2">No active sprint</span>
        <Button variant="ghost" size="sm" onClick={onOpenBacklog} className="-mr-3 ml-auto">
          Plan in Backlog
        </Button>
      </div>
    );
  return (
    <div className="flex h-10 min-w-0 items-center gap-3 text-[13px]">
      <span className="shrink-0 font-medium text-foreground">{sprint.name}</span>
      <span className="shrink-0 tabular-nums text-fg-3">{formatDateRange(sprint.startDate, sprint.endDate)}</span>
      {sprint.goal && <span className="hidden min-w-0 truncate text-fg-3 lg:block">· {sprint.goal}</span>}
      <span className="ml-auto flex shrink-0 items-center gap-2.5">
        <span className="tabular-nums text-fg-2">
          {stats.donePts} of {ptsText(stats.totalPts)}
        </span>
        <Progress pct={stats.pct} className="w-20" />
        <Button variant="ghost" size="sm" onClick={() => onComplete(sprint.id)} className="-mr-3">
          Complete sprint
        </Button>
      </span>
    </div>
  );
};

interface SectionSpec {
  key: string;
  title: string;
  sprint: TaskSprint | null;
  items: TaskItem[];
  action: React.ReactNode;
}

export interface TaskBacklogProps {
  activeSprint: TaskSprint | null;
  plannedSprints: TaskSprint[];
  sprintItems: (sprint: TaskSprint) => TaskItem[];
  backlogItems: TaskItem[];
  projects: TaskProject[];
  getUser: (id: string) => UserProfile;
  selectedId: string | null;
  onOpen: (id: string) => void;
  onToggle: (id: string) => void;
  sprintOptions: SelectOption[];
  onMoveToSprint: (task: TaskItem, value: string) => void;
  onStartSprint: (id: string) => void;
  onCompleteSprint: (id: string) => void;
  onCreateSprint: (name: string, goal: string) => void;
  nextSprintName: string;
}

/**
 * Sprints and the backlog as headed sections, Notion style: no boxes, one shared table per section
 * (the column header shows once, on the first table), a sprint picker on every row.
 */
export const TaskBacklog: React.FC<TaskBacklogProps> = (p) => {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');

  const extraColumns: DataColumn<TaskItem>[] = [
    {
      id: 'points',
      header: 'Points',
      width: 64,
      align: 'right',
      sortValue: (t) => t.storyPoints ?? -1,
      cell: (t) => <span className="text-[13px] tabular-nums text-fg-2">{t.storyPoints ?? '—'}</span>,
    },
    {
      id: 'sprint',
      header: 'Sprint',
      width: 160,
      cell: (t) => (
        <span onClick={(e) => e.stopPropagation()} className="flex w-full min-w-0">
          <Select
            variant="property"
            value={t.sprintId ?? '__backlog__'}
            onValueChange={(v) => p.onMoveToSprint(t, v)}
            options={p.sprintOptions}
            aria-label={`Sprint for ${t.title}`}
            className="w-full text-fg-2"
          />
        </span>
      ),
    },
  ];

  const sections: SectionSpec[] = [
    ...(p.activeSprint
      ? [
          {
            key: p.activeSprint.id,
            title: p.activeSprint.name,
            sprint: p.activeSprint,
            items: p.sprintItems(p.activeSprint),
            action: (
              <Button variant="ghost" size="sm" onClick={() => p.onCompleteSprint(p.activeSprint!.id)}>
                Complete sprint
              </Button>
            ),
          },
        ]
      : []),
    ...p.plannedSprints.map((s) => ({
      key: s.id,
      title: s.name,
      sprint: s,
      items: p.sprintItems(s),
      action: (
        <Button variant="ghost" size="sm" onClick={() => p.onStartSprint(s.id)}>
          <Play className="h-3.5 w-3.5" />
          Start sprint
        </Button>
      ),
    })),
    {
      key: '__backlog__',
      title: 'Backlog',
      sprint: null,
      items: p.backlogItems,
      action: (
        <Button variant="ghost" size="sm" onClick={() => setCreating((o) => !o)} aria-expanded={creating}>
          <Plus className="h-3.5 w-3.5" />
          New sprint
        </Button>
      ),
    },
  ];
  const firstWithRows = sections.find((s) => s.items.length > 0 && !collapsed[s.key])?.key;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    p.onCreateSprint(name.trim(), goal.trim());
    setName('');
    setGoal('');
    setCreating(false);
  };

  return (
    <div className="space-y-6">
      {sections.map((s) => {
        const open = !collapsed[s.key];
        return (
          <section key={s.key} aria-label={s.title}>
            <header className="flex h-10 min-w-0 items-center gap-2.5 text-[13px]">
              <button
                type="button"
                onClick={() => setCollapsed((c) => ({ ...c, [s.key]: open }))}
                aria-expanded={open}
                className="-ml-1.5 inline-flex h-8 min-w-0 items-center gap-1.5 rounded-md px-1.5 cursor-pointer transition-colors duration-150 hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <ChevronRight
                  className={cn('h-3.5 w-3.5 shrink-0 text-fg-3 transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)]', open && 'rotate-90')}
                />
                <span className="truncate text-sm font-semibold text-foreground">{s.title}</span>
              </button>
              {s.sprint?.status === 'active' && (
                <span className="cal-tone-green shrink-0 rounded-full bg-[var(--ce-bg)] px-2 py-0.5 text-xs font-medium text-[var(--ce-text)]">Active</span>
              )}
              {s.sprint && <span className="shrink-0 tabular-nums text-fg-3">{formatDateRange(s.sprint.startDate, s.sprint.endDate)}</span>}
              <span className="shrink-0 tabular-nums text-fg-3">
                · {s.items.length} {s.items.length === 1 ? 'task' : 'tasks'} · {ptsText(points(s.items))}
              </span>
              {s.sprint?.goal && <span className="hidden min-w-0 truncate text-fg-3 xl:block">· {s.sprint.goal}</span>}
              <span className="-mr-3 ml-auto shrink-0">{s.action}</span>
            </header>
            {open &&
              (s.items.length === 0 ? (
                <p className="border-b border-border px-2 py-3 text-[13px] text-fg-3">
                  {s.sprint ? 'No tasks yet. Move tasks here from the sprint picker on any row.' : 'The backlog is empty.'}
                </p>
              ) : (
                <TaskListTable
                  ariaLabel={s.title}
                  tasks={s.items}
                  projects={p.projects}
                  getUser={p.getUser}
                  selectedId={p.selectedId}
                  onOpen={p.onOpen}
                  onToggle={p.onToggle}
                  showProject={false}
                  extraColumns={extraColumns}
                  headerless={s.key !== firstWithRows}
                  empty={null}
                />
              ))}
            {s.key === '__backlog__' && creating && (
              <form onSubmit={submit} className="mt-3 flex flex-wrap items-end gap-3">
                <label className="flex min-w-[160px] flex-1 flex-col gap-1.5">
                  <span className="text-xs font-medium text-fg-2">Sprint name</span>
                  <input
                    autoFocus
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    onKeyDown={(e) => e.key === 'Escape' && setCreating(false)}
                    placeholder={p.nextSprintName}
                    className="h-8 rounded-md border border-border bg-background px-2.5 text-[13px] text-foreground placeholder:text-fg-3 transition-colors duration-150 focus:border-fg-3 focus:outline-none"
                  />
                </label>
                <label className="flex min-w-[220px] flex-[2] flex-col gap-1.5">
                  <span className="text-xs font-medium text-fg-2">Goal</span>
                  <input
                    value={goal}
                    onChange={(e) => setGoal(e.target.value)}
                    onKeyDown={(e) => e.key === 'Escape' && setCreating(false)}
                    placeholder="What should this sprint ship?"
                    className="h-8 rounded-md border border-border bg-background px-2.5 text-[13px] text-foreground placeholder:text-fg-3 transition-colors duration-150 focus:border-fg-3 focus:outline-none"
                  />
                </label>
                <Button type="submit" size="sm">
                  Create sprint
                </Button>
              </form>
            )}
          </section>
        );
      })}
    </div>
  );
};
