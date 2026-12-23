import React from 'react';
import { AlertCircle } from 'lucide-react';
import { cn } from '../../../lib/cn';
import { formatTaskDueDate } from '../../../lib/taskDates';
import type { TaskItem, TaskProject } from '../../../types/achilles';
import { formatDate } from '../deliveryWork/dates';
import { STATUS_TONE_CLASS } from '../taskVisuals';
import { WorkStatusBadge, WorkTypeIcon } from './Visuals';
import type { CustomWorkType } from './types';
import { kindOf, stageLabel } from './workflow';
import { isBlocked, projectOf, readinessOf } from './workRules';

const DAY_MS = 86_400_000;

const toMs = (iso: string): number | null => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const ms = Date.parse(`${iso}T00:00:00Z`);
  return Number.isFinite(ms) ? ms : null;
};

export interface AllWorkTimelineProps {
  items: TaskItem[];
  allItems: TaskItem[];
  projects: TaskProject[];
  customTypes: CustomWorkType[];
  onOpen: (id: string) => void;
  /** Every item on screen, so bars in different groups share one time scale. */
  scaleItems?: TaskItem[];
}

export const AllWorkTimeline: React.FC<AllWorkTimelineProps> = ({
  items,
  allItems,
  projects,
  customTypes,
  onOpen,
  scaleItems = items,
}) => {
  const scheduled = items
    .filter((item) => item.dueDate)
    .slice()
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate) || (a.key ?? a.id).localeCompare(b.key ?? b.id));
  const unscheduled = items.filter((item) => !item.dueDate);
  const dates = scaleItems
    .filter((item) => item.dueDate)
    .flatMap((item) => [item.startDate, item.dueDate])
    .filter((value): value is string => !!value && toMs(value) !== null)
    .sort();
  const minMs = dates.length ? toMs(dates[0])! : null;
  const maxMs = dates.length ? toMs(dates[dates.length - 1])! : null;
  const span = minMs !== null && maxMs !== null ? Math.max(DAY_MS, maxMs + DAY_MS - minMs) : 0;
  const targetDate = scheduled
    .map((item) => projectOf(item, projects))
    .map((project) => {
      if (!project) return '';
      const extra = project as TaskProject & { targetDate?: string; target?: string; date?: string };
      return extra.targetDate ?? extra.target ?? extra.date ?? '';
    })
    .find((value) => !!value && toMs(value) !== null && minMs !== null && maxMs !== null && toMs(value)! >= minMs && toMs(value)! <= maxMs + DAY_MS);
  const targetLeft = targetDate && minMs !== null ? ((toMs(targetDate)! - minMs) / span) * 100 : null;

  return (
    <div className="space-y-4">
      {scheduled.length > 0 && (
        <div className="overflow-hidden rounded-lg border border-border bg-card">
          <div className="flex items-center justify-between gap-3 border-b border-border px-3 py-2 text-xs tabular-nums text-fg-3">
            <span>{formatDate(dates[0])}</span>
            <span>{formatDate(dates[dates.length - 1])}</span>
          </div>
          <div className="relative divide-y divide-border/70">
            {targetLeft !== null && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute bottom-0 top-0 z-10 w-px bg-orange-500"
                style={{ left: `calc(38% + ${targetLeft * 0.58}%)` }}
              >
                <span className="absolute -top-0.5 left-1 whitespace-nowrap rounded bg-background px-1 text-[10px] font-medium text-orange-600">
                  Target
                </span>
              </div>
            )}
            {scheduled.map((task) => {
              const startIso = task.startDate && toMs(task.startDate) !== null ? task.startDate : task.dueDate;
              const startMs = toMs(startIso) ?? minMs ?? 0;
              const dueMs = toMs(task.dueDate) ?? startMs;
              const left = minMs !== null ? Math.max(0, ((startMs - minMs) / span) * 100) : 0;
              const width = minMs !== null ? Math.min(100 - left, Math.max(2.5, ((dueMs + DAY_MS - startMs) / span) * 100)) : 100;
              const blocked = isBlocked(task, allItems);
              return (
                <div key={task.id} className="grid grid-cols-[minmax(180px,38%)_minmax(0,58%)] items-center gap-2 px-3 py-2.5 max-md:grid-cols-1 max-md:gap-1.5">
                  <button
                    type="button"
                    onClick={() => onOpen(task.id)}
                    className="flex min-w-0 items-center gap-1.5 rounded-md text-left outline-none cursor-pointer focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <WorkTypeIcon kind={kindOf(task)} />
                    <span className="shrink-0 text-xs tabular-nums text-fg-3">{task.key ?? '—'}</span>
                    <span className="truncate text-[13px] font-medium text-foreground">{task.title}</span>
                  </button>
                  <div className="flex min-w-0 items-center gap-2">
                    <div className="relative h-6 min-w-0 flex-1 rounded bg-muted/50">
                      <button
                        type="button"
                        onClick={() => onOpen(task.id)}
                        aria-label={`Open ${task.key ?? task.title} on timeline`}
                        className={cn(
                          STATUS_TONE_CLASS[task.status],
                          'absolute top-1 flex h-4 min-w-2 cursor-pointer items-center justify-center rounded-full bg-[var(--ce-bar)] px-1 text-[10px] font-semibold text-white outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                        )}
                        style={{ left: `${left}%`, width: `${width}%` }}
                      >
                        {blocked ? <AlertCircle className="h-2.5 w-2.5" aria-hidden="true" /> : null}
                      </button>
                    </div>
                    <span className="w-20 shrink-0 text-right text-xs tabular-nums text-fg-2">
                      {formatTaskDueDate(task.dueDate, { completed: task.completed, status: task.status })}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
      {unscheduled.length > 0 && (
        <section aria-label="Unscheduled" className="overflow-hidden rounded-lg border border-border bg-card">
          <h4 className="border-b border-border px-3 py-2 text-[13px] font-semibold text-foreground">
            Unscheduled <span className="font-normal text-fg-3">({unscheduled.length})</span>
          </h4>
          <ul className="divide-y divide-border/70">
            {unscheduled.map((task) => (
              <li key={task.id}>
                <button
                  type="button"
                  onClick={() => onOpen(task.id)}
                  className="flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left transition-colors duration-150 hover:bg-hover cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <WorkTypeIcon kind={kindOf(task)} />
                  <span className="shrink-0 text-xs tabular-nums text-fg-3">{task.key ?? '—'}</span>
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">{task.title}</span>
                  <WorkStatusBadge item={task} customTypes={customTypes} />
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <table aria-label="Timeline table" className="sr-only">
        <caption>Timeline equivalent</caption>
        <thead>
          <tr>
            <th scope="col">Key</th>
            <th scope="col">Title</th>
            <th scope="col">Start</th>
            <th scope="col">Due</th>
            <th scope="col">Status</th>
            <th scope="col">Impact</th>
          </tr>
        </thead>
        <tbody>
          {items.map((task) => (
            <tr key={task.id}>
              <td>{task.key ?? '—'}</td>
              <td>{task.title}</td>
              <td>{task.startDate || task.dueDate || 'Unscheduled'}</td>
              <td>{task.dueDate || 'Unscheduled'}</td>
              <td>{stageLabel(task, customTypes)}</td>
              <td>{readinessOf(task, allItems)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {items.length === 0 && <p className="py-10 text-center text-[13px] text-fg-3">No work matches this view.</p>}
    </div>
  );
};
