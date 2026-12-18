import React, { useMemo, useState } from 'react';
import { CalendarDays, ChevronLeft, ChevronRight, Layers, Megaphone } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import {
  addMonths,
  formatMonthYear,
  formatShortDate,
  getMonthGridDates,
  parseIsoDate,
} from '../../../../lib/schedule';
import { WORKSPACE_TODAY_ISO } from '../../../../lib/taskDates';
import type { TaskItem, Team } from '../../../../types/achilles';
import type { WorkTeams } from '../contract';
import { contextName } from './WorkTeamBits';

type CalendarMode = 'publication' | 'deadline';

interface CalendarEntry {
  item: TaskItem;
  dateOn: string;
  kind: 'Publication' | 'Deadline';
  key: string;
}

function isEpic(item: TaskItem): boolean {
  return item.issueType === 'epic';
}

function scheduledEntry(item: TaskItem, mode: CalendarMode): { dateOn: string; kind: 'Publication' | 'Deadline' } | null {
  if (mode === 'publication' && item.publishDate) {
    return { dateOn: item.publishDate, kind: 'Publication' };
  }
  if (item.dueDate) return { dateOn: item.dueDate, kind: 'Deadline' };
  return null;
}

function monthRange(anchorIso: string): { first: string; last: string } {
  const date = parseIsoDate(anchorIso);
  const year = date.getFullYear();
  const month = date.getMonth();
  const lastDay = new Date(year, month + 1, 0, 12, 0, 0, 0).getDate();
  const pad = (value: number) => String(value).padStart(2, '0');
  return {
    first: `${year}-${pad(month + 1)}-01`,
    last: `${year}-${pad(month + 1)}-${pad(lastDay)}`,
  };
}

export interface TeamCalendarProps {
  workTeams: WorkTeams;
  team: Team;
  /** Opens a work item through the shell inspector. Calendar itself never writes events. */
  onOpenWork?: (id: string) => void;
}

/**
 * Team Calendar over the same visible team work as the Work tab. Publication uses the publish
 * date when set and otherwise falls back to the deadline; Deadline always uses the due date.
 * Rows without a date for the active mode are listed under Unscheduled. This view only reads
 * task dates and never creates personal calendar events or subscriptions.
 */
export const TeamCalendar: React.FC<TeamCalendarProps> = ({ workTeams, team, onOpenWork }) => {
  const [mode, setMode] = useState<CalendarMode>('publication');
  const [anchor, setAnchor] = useState(WORKSPACE_TODAY_ISO);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);

  const focus = workTeams.focus;
  const focusContext = focus ? workTeams.contexts.find((context) => context.key === focus) : undefined;
  const items = workTeams.work(team.id, focus).filter((item) => !isEpic(item));

  const { entries, unscheduled } = useMemo(() => {
    const rows: CalendarEntry[] = [];
    const pending: TaskItem[] = [];
    for (const item of items) {
      const slot = scheduledEntry(item, mode);
      if (!slot) {
        pending.push(item);
        continue;
      }
      rows.push({
        key: `${slot.kind}:${item.id}`,
        item,
        dateOn: slot.dateOn,
        kind: slot.kind,
      });
    }
    rows.sort(
      (a, b) =>
        a.dateOn.localeCompare(b.dateOn) ||
        (a.item.key ?? a.item.title).localeCompare(b.item.key ?? b.item.title) ||
        a.item.id.localeCompare(b.item.id)
    );
    pending.sort(
      (a, b) =>
        (a.key ?? a.title).localeCompare(b.key ?? b.title) || a.id.localeCompare(b.id)
    );
    return { entries: rows, unscheduled: pending };
  }, [items, mode]);

  const { first, last } = monthRange(anchor);
  const cells = useMemo(() => {
    const date = parseIsoDate(anchor);
    return getMonthGridDates(date.getFullYear(), date.getMonth(), 1);
  }, [anchor]);
  const monthEntries = entries.filter((entry) => entry.dateOn >= first && entry.dateOn <= last);
  const selectedEntries = selectedDay ? entries.filter((entry) => entry.dateOn === selectedDay) : [];

  const openItem = (item: TaskItem) => {
    onOpenWork?.(item.id);
  };

  const renderEntry = (entry: CalendarEntry, compact = false) => {
    const label = `${entry.kind}: ${entry.item.title}`;
    return (
      <button
        key={`${entry.key}:${compact ? 'compact' : 'full'}`}
        type="button"
        onClick={() => openItem(entry.item)}
        aria-label={label}
        className={
          compact
            ? `flex w-full items-center gap-1 truncate rounded-[5px] border px-1.5 py-0.5 text-left text-[11px] font-medium transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
                entry.kind === 'Publication'
                  ? 'border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                  : 'border-sky-500/25 bg-sky-500/10 text-sky-700 dark:text-sky-300'
              }`
            : 'flex min-h-9 w-full items-center gap-2 rounded-md border border-border bg-background px-2.5 py-1.5 text-left text-sm text-foreground transition-colors duration-150 hover:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11'
        }
      >
        {entry.kind === 'Publication' ? (
          <Megaphone className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <CalendarDays className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        )}
        <span className="min-w-0 flex-1 truncate">{entry.item.title}</span>
        {!compact && (
          <span className="shrink-0 text-[11px] font-medium text-fg-3">{entry.kind}</span>
        )}
      </button>
    );
  };

  return (
    <section aria-label={`${team.name} calendar`} className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-[15px] font-semibold text-foreground">
            <CalendarDays className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            Team calendar
          </h2>
          <p className="mt-1 text-xs text-fg-3">
            {mode === 'publication'
              ? 'Publication uses the publish date when set, otherwise falls back to the deadline.'
              : 'Deadline always uses the internal due date.'}
          </p>
        </div>
        <div
          role="group"
          aria-label="Team calendar mode"
          className="inline-flex items-center rounded-md border border-border bg-muted/60 p-0.5"
        >
          {(['publication', 'deadline'] as const).map((option) => {
            const label = option === 'publication' ? 'Publication' : 'Deadline';
            const active = mode === option;
            return (
              <button
                key={option}
                type="button"
                aria-pressed={active}
                onClick={() => setMode(option)}
                className={`h-8 rounded-[5px] px-2.5 text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11 ${
                  active ? 'bg-background text-foreground shadow-2xs' : 'text-fg-2 hover:text-foreground'
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      {focusContext && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-2">
          <Layers className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
          <span>
            Work in <span className="font-medium text-foreground">{contextName(workTeams.contexts, focus)}</span> by focus.
          </span>
          <button
            type="button"
            onClick={() => workTeams.setFocus(null)}
            className="inline-flex h-7 items-center rounded-md px-1.5 text-xs font-medium text-primary transition-colors duration-150 hover:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            Clear focus
          </button>
        </div>
      )}

      <div className="overflow-hidden rounded-lg border border-border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
          <div className="flex items-center gap-1">
            <Button
              variant="outline"
              size="iconSm"
              aria-label="Previous month"
              onClick={() => {
                setSelectedDay(null);
                setAnchor(addMonths(anchor, -1));
              }}
            >
              <ChevronLeft className="h-4 w-4" aria-hidden="true" />
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setSelectedDay(null);
                setAnchor(WORKSPACE_TODAY_ISO);
              }}
              className="max-md:h-10"
            >
              Today
            </Button>
            <Button
              variant="outline"
              size="iconSm"
              aria-label="Next month"
              onClick={() => {
                setSelectedDay(null);
                setAnchor(addMonths(anchor, 1));
              }}
            >
              <ChevronRight className="h-4 w-4" aria-hidden="true" />
            </Button>
          </div>
          <h3 className="text-sm font-semibold tracking-[-0.01em] text-foreground tabular-nums">
            {formatMonthYear(anchor)}
          </h3>
        </div>

        <div className="overflow-x-auto">
          <div className="min-w-[640px]">
            <div className="grid grid-cols-7 border-b border-border bg-muted/30">
              {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((label) => (
                <div
                  key={label}
                  className="border-r border-border px-2 py-2 text-xs font-medium uppercase tracking-wider text-fg-3 last:border-r-0"
                >
                  {label}
                </div>
              ))}
            </div>
            <div className="grid grid-cols-7">
              {cells.map((cell) => {
                const dayEntries = monthEntries.filter((entry) => entry.dateOn === cell.iso);
                const selected = selectedDay === cell.iso;
                return (
                  <div
                    key={cell.iso}
                    className={`min-h-24 border-b border-r border-border p-1.5 [&:nth-child(7n)]:border-r-0 ${
                      cell.inCurrentMonth ? 'bg-background' : 'bg-muted/25'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedDay(selected ? null : cell.iso)}
                      aria-label={`${formatShortDate(cell.iso)} · ${dayEntries.length} ${dayEntries.length === 1 ? 'entry' : 'entries'}`}
                      aria-pressed={selected}
                      className={`inline-flex h-7 min-w-7 items-center justify-center rounded-md px-1.5 text-xs font-semibold tabular-nums transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-10 max-md:min-w-10 ${
                        cell.iso === WORKSPACE_TODAY_ISO
                          ? 'bg-primary text-primary-foreground'
                          : cell.inCurrentMonth
                            ? 'text-foreground hover:bg-accent'
                            : 'text-fg-3 hover:bg-accent'
                      }`}
                    >
                      {cell.dayNumber}
                    </button>
                    <div className="mt-1 space-y-0.5">
                      {dayEntries.map((entry) => renderEntry(entry, true))}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {selectedDay && (
        <section aria-label={`Work on ${formatShortDate(selectedDay)}`} className="rounded-lg border border-border bg-card p-3">
          <h3 className="text-sm font-semibold text-foreground">{formatShortDate(selectedDay)}</h3>
          {selectedEntries.length === 0 ? (
            <p className="mt-2 text-xs text-fg-3">No scheduled work on this day.</p>
          ) : (
            <ul className="mt-2 space-y-1">
              {selectedEntries.map((entry) => (
                <li key={`${entry.key}:day`}>{renderEntry(entry)}</li>
              ))}
            </ul>
          )}
        </section>
      )}

      <section aria-label="Unscheduled work">
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="text-sm font-semibold text-foreground">Unscheduled</h3>
          <span className="text-xs font-normal tabular-nums text-fg-3">{unscheduled.length}</span>
        </div>
        {unscheduled.length === 0 ? (
          <p className="mt-1 text-xs text-fg-3">No unscheduled work for this mode.</p>
        ) : (
          <ul className="mt-2 space-y-1">
            {unscheduled.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => openItem(item)}
                  aria-label={`Unscheduled: ${item.title}`}
                  className="flex min-h-9 w-full items-center gap-2 rounded-md border border-border bg-background px-2.5 py-1.5 text-left text-sm text-foreground transition-colors duration-150 hover:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11"
                >
                  <span className="min-w-0 flex-1 truncate">{item.title}</span>
                  <span className="shrink-0 text-[11px] font-medium text-fg-3">{item.key ?? 'Work'}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </section>
  );
};
