import React from 'react';
import { AlertCircle } from 'lucide-react';
import { Checkbox } from '../../../../components/ui/checkbox';
import { cn } from '../../../../lib/cn';
import { STATUS_TONE_CLASS } from '../../taskVisuals';
import type { WorkItemSummary } from '../../../../api/clients/work/items';
import type { WorkProject } from '../../../../api/clients/work/contexts';
import { DueDate, WorkStatusBadge, WorkType } from './ItemBits';
import { formatDateOnly, isTerminal, statusForIcon, statusLabel } from './labels';

const DAY_MS = 86_400_000;

function parseDay(value: string | null | undefined): number | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) ? ms : null;
}

function rangeFor(item: WorkItemSummary): { start: string; due: string; startMs: number; dueMs: number } | null {
  const dueMs = parseDay(item.dueOn);
  if (dueMs === null || !item.dueOn) return null;
  const startMs = parseDay(item.startOn);
  if (startMs !== null && startMs <= dueMs && item.startOn) {
    return { start: item.startOn, due: item.dueOn, startMs, dueMs };
  }
  return { start: item.dueOn, due: item.dueOn, startMs: dueMs, dueMs };
}

function impactLabel(item: WorkItemSummary, targetOn: string | null): string {
  if (item.isBlocked) {
    return item.hasRestrictedBlockers ? 'Blocked · restricted blockers' : 'Blocked';
  }
  if (item.hasRestrictedBlockers) return 'Restricted blockers';
  if (item.childTotalCount > 0) {
    return `${item.childDoneCount}/${item.childTotalCount} children`;
  }
  if (targetOn && item.dueOn && item.dueOn > targetOn) return 'After target';
  if (isTerminal(item.category)) return 'Done';
  return 'Ready';
}

export interface ItemsTimelineProps {
  items: readonly WorkItemSummary[];
  projects: readonly WorkProject[];
  onOpen: (id: string) => void;
  caption?: string;
  selectedIds?: ReadonlySet<string>;
  onToggleSelect?: (id: string, checked: boolean) => void;
  /** Every item on screen, so bars in different groups share one time scale. */
  scaleItems?: readonly WorkItemSummary[];
}

export const ItemsTimeline: React.FC<ItemsTimelineProps> = ({
  items,
  projects,
  onOpen,
  caption = 'Timeline',
  selectedIds,
  onToggleSelect,
  scaleItems = items,
}) => {
  const projectTarget = (item: WorkItemSummary): string | null => {
    if (!item.projectId) return null;
    const project = projects.find((row) => row.id === item.projectId);
    return project?.targetOn ?? null;
  };
  const scheduled = items
    .map((item) => ({ item, range: rangeFor(item) }))
    .filter((entry): entry is { item: WorkItemSummary; range: NonNullable<ReturnType<typeof rangeFor>> } =>
      entry.range !== null,
    )
    .sort((a, b) => a.range.dueMs - b.range.dueMs || a.item.key.localeCompare(b.item.key));
  const unscheduled = items.filter((item) => rangeFor(item) === null);

  const scale = scaleItems.flatMap((item) => rangeFor(item) ?? []);
  // Reduce rather than spread: a workspace can hold more items than a call takes arguments.
  const minMs = scale.length ? scale.reduce((min, range) => Math.min(min, range.startMs), Infinity) : null;
  const maxMs = scale.length ? scale.reduce((max, range) => Math.max(max, range.dueMs), -Infinity) : null;
  const spanMs = minMs !== null && maxMs !== null ? Math.max(DAY_MS, maxMs + DAY_MS - minMs) : 0;
  const target = scheduled
    .map(({ item, range }) => ({ date: projectTarget(item), range }))
    .find(({ date }) => {
      const ms = parseDay(date);
      return date !== null && ms !== null && minMs !== null && maxMs !== null && ms >= minMs && ms <= maxMs;
    });
  const targetMs = target ? parseDay(target.date) : null;
  const targetLeft = targetMs !== null && minMs !== null && spanMs > 0
    ? ((targetMs - minMs) / spanMs) * 100
    : null;
  const rangeStart = minMs !== null ? formatDateOnly(new Date(minMs).toISOString().slice(0, 10)) : '';
  const rangeEnd = maxMs !== null ? formatDateOnly(new Date(maxMs).toISOString().slice(0, 10)) : '';

  const checkbox = (item: WorkItemSummary) =>
    onToggleSelect ? (
      <Checkbox
        checked={selectedIds?.has(item.id) ?? false}
        onCheckedChange={(checked) => onToggleSelect(item.id, checked)}
        aria-label={`Select ${item.key}`}
      />
    ) : null;

  return (
    <div className="space-y-4" aria-label={caption}>
      {scheduled.length > 0 && (
        <div className="overflow-hidden rounded-lg border border-border bg-card">
          <div className="flex items-center justify-between gap-3 border-b border-border px-3 py-2 text-xs tabular-nums text-fg-3">
            <span>{rangeStart}</span>
            <span>{rangeEnd}</span>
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
            {scheduled.map(({ item, range }) => {
              const left = minMs !== null ? Math.max(0, ((range.startMs - minMs) / spanMs) * 100) : 0;
              const width = minMs !== null
                ? Math.min(100 - left, Math.max(2.5, ((range.dueMs + DAY_MS - range.startMs) / spanMs) * 100))
                : 100;
              const project = item.projectId
                ? projects.find((row) => row.id === item.projectId)
                : undefined;
              const impact = impactLabel(item, project?.targetOn ?? null);
              const flag = item.isBlocked || item.hasRestrictedBlockers || impact === 'After target';
              return (
                <div
                  key={item.id}
                  className="grid grid-cols-[minmax(180px,38%)_minmax(0,58%)] items-center gap-2 px-3 py-2.5 max-md:grid-cols-1 max-md:gap-1.5"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    {checkbox(item)}
                    <button
                      type="button"
                      onClick={() => onOpen(item.id)}
                      className="flex min-w-0 items-center gap-1.5 rounded-md text-left outline-none cursor-pointer focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      <WorkType typeKey={item.typeKey} iconOnly />
                      <span className="shrink-0 text-xs tabular-nums text-fg-3">{item.key}</span>
                      <span className="truncate text-[13px] font-medium text-foreground">{item.title}</span>
                    </button>
                  </div>
                  <div className="flex min-w-0 items-center gap-2">
                    <div className="relative h-6 min-w-0 flex-1 rounded bg-muted/50">
                      <button
                        type="button"
                        onClick={() => onOpen(item.id)}
                        aria-label={`Open ${item.key} on timeline, ${formatDateOnly(range.start)} to ${formatDateOnly(range.due)}, ${impact}`}
                        title={`${formatDateOnly(range.start)} to ${formatDateOnly(range.due)} · ${impact}`}
                        className={cn(
                          STATUS_TONE_CLASS[statusForIcon(item.category)],
                          'absolute top-1 flex h-4 min-w-2 cursor-pointer items-center justify-center rounded-full bg-[var(--ce-bar)] px-1 text-[10px] font-semibold text-white outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                        )}
                        style={{ left: `${left}%`, width: `${width}%` }}
                      >
                        {flag ? <AlertCircle className="h-2.5 w-2.5" aria-hidden="true" /> : null}
                      </button>
                    </div>
                    <span className="w-20 shrink-0 text-right text-xs tabular-nums text-fg-2">
                      <DueDate value={item.dueOn} category={item.category} className="text-xs" />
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
          <h4 className="flex items-baseline gap-2 border-b border-border px-3 py-2 text-[13px] font-semibold text-foreground">
            Unscheduled
            <span className="text-[11px] font-normal tabular-nums text-fg-3">{unscheduled.length}</span>
          </h4>
          <ul className="divide-y divide-border/70">
            {unscheduled.map((item) => (
              <li key={item.id} className="flex items-center gap-2 px-3 py-2">
                {checkbox(item)}
                <button
                  type="button"
                  onClick={() => onOpen(item.id)}
                  className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md text-left transition-colors duration-150 hover:bg-hover cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <WorkType typeKey={item.typeKey} iconOnly />
                  <span className="shrink-0 text-xs tabular-nums text-fg-3">{item.key}</span>
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
                    {item.title}
                  </span>
                  <WorkStatusBadge typeKey={item.typeKey} category={item.category} />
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
          {items.map((item) => {
            const range = rangeFor(item);
            const project = item.projectId
              ? projects.find((row) => row.id === item.projectId)
              : undefined;
            return (
              <tr key={item.id}>
                <td>{item.key}</td>
                <td>{item.title}</td>
                <td>{range ? range.start : 'Unscheduled'}</td>
                <td>{range ? range.due : 'Unscheduled'}</td>
                <td>{statusLabel(item.typeKey, item.category)}</td>
                <td>{impactLabel(item, project?.targetOn ?? null)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {items.length === 0 && (
        <p className="py-10 text-center text-[13px] text-fg-3">No work matches this view.</p>
      )}
    </div>
  );
};
