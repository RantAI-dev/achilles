import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '../../components/ui/menu';
import { TODAY_BADGE } from '../../lib/calendarTone';
import { cn } from '../../lib/cn';
import { addMonths, formatMonthYear, formatShortDate, getMonthGridDates, parseIsoDate } from '../../lib/schedule';
import { normalizeTaskDate, WORKSPACE_TODAY_ISO } from '../../lib/taskDates';
import type { TaskItem } from '../../types/achilles';
import { WorkDayChips } from './WorkDayChips';

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export interface WorkMonthCalendarProps {
  tasks: TaskItem[];
  selectedId: string | null;
  onOpen: (id: string) => void;
  /** The date work sits on; a publish date falls back to the due date. */
  dateField?: 'due' | 'publish';
  /** Names the calendar region, such as a team's calendar. */
  label?: string;
}

/** Where a work item sits on the month, and whether that is its publication or its deadline. */
// Dates in the old short form ("Dec 4", "Today") still land on their day.
const placeOf = (task: TaskItem, field: 'due' | 'publish') => {
  const publish = field === 'publish' ? normalizeTaskDate(task.publishDate) : '';
  if (publish) return { on: publish, publication: true };
  const due = normalizeTaskDate(task.dueDate);
  return due ? { on: due, publication: false } : null;
};

/**
 * Work on its due dates, as a month in the Notion Calendar style: pastel chips in the status tone,
 * today as a red square. The grid fills the panel; the columns narrow instead of scrolling sideways.
 */
export const WorkMonthCalendar: React.FC<WorkMonthCalendarProps> = ({ tasks, selectedId, onOpen, dateField, label }) => {
  const field = dateField ?? 'due';
  // A calendar that can switch dates names each chip by the date it sits on.
  const titled = dateField !== undefined;
  const [anchor, setAnchor] = useState(WORKSPACE_TODAY_ISO);
  const cells = useMemo(() => {
    const date = parseIsoDate(anchor);
    return getMonthGridDates(date.getFullYear(), date.getMonth(), 1);
  }, [anchor]);
  const byDay = useMemo(() => {
    const map = new Map<string, { task: TaskItem; publication: boolean }[]>();
    for (const task of tasks) {
      const place = placeOf(task, field);
      if (!place) continue;
      map.set(place.on, [...(map.get(place.on) ?? []), { task, publication: place.publication }]);
    }
    return map;
  }, [tasks, field]);
  const undated = tasks.filter((t) => !placeOf(t, field));

  return (
    <section aria-label={label ?? `Work in ${formatMonthYear(anchor)}`} className="flex h-full min-h-0 flex-col">
      <div className="flex h-12 shrink-0 items-center gap-1">
        <h2 className="mr-auto text-[15px] font-semibold tracking-[-0.01em] text-foreground">{formatMonthYear(anchor)}</h2>
        {undated.length > 0 && (
          <MenuRoot>
            <MenuTrigger className="mr-1 inline-flex h-8 items-center gap-1 rounded-md px-2 text-xs text-fg-3 transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40">
              {undated.length} without a {titled ? 'date' : 'due date'}
              <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            </MenuTrigger>
            <MenuContent side="bottom" align="end" aria-label="Unscheduled work" className="max-h-80 min-w-56 max-w-80">
              {undated.map((task) => (
                <MenuItem key={task.id} onClick={() => onOpen(task.id)}>
                  <span className="min-w-0 flex-1 truncate">{task.title}</span>
                  {task.key && <span className="shrink-0 text-[11px] text-fg-3">{task.key}</span>}
                </MenuItem>
              ))}
            </MenuContent>
          </MenuRoot>
        )}
        <Button variant="ghost" size="iconSm" aria-label="Previous month" onClick={() => setAnchor(addMonths(anchor, -1))}>
          <ChevronLeft className="h-4 w-4" />
        </Button>
        <Button variant="ghost" size="sm" onClick={() => setAnchor(WORKSPACE_TODAY_ISO)}>
          Today
        </Button>
        <Button variant="ghost" size="iconSm" aria-label="Next month" onClick={() => setAnchor(addMonths(anchor, 1))}>
          <ChevronRight className="h-4 w-4" />
        </Button>
      </div>
      <div className="grid shrink-0 grid-cols-7 border-b border-border">
        {WEEKDAYS.map((d) => (
          <div key={d} className="px-2.5 py-1.5 text-xs text-muted-foreground">
            {d}
          </div>
        ))}
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-7" style={{ gridTemplateRows: `repeat(${cells.length / 7}, minmax(112px, 1fr))` }}>
        {cells.map((cell) => {
          const items = byDay.get(cell.iso) ?? [];
          const first = cell.dayNumber === 1;
          return (
            <div
              key={cell.iso}
              aria-label={`${formatShortDate(cell.iso)}, ${items.length} ${titled ? (items.length === 1 ? 'entry' : 'entries') : 'due'}`}
              role="group"
              className={cn(
                'flex min-w-0 flex-col gap-px overflow-hidden border-b border-r border-border p-1.5 [&:nth-child(7n)]:border-r-0',
                !cell.inCurrentMonth && 'bg-muted/25'
              )}
            >
              <span
                className={cn(
                  'mb-0.5 inline-flex h-6 min-w-6 items-center justify-center self-start px-1.5 text-xs font-semibold tabular-nums',
                  cell.iso === WORKSPACE_TODAY_ISO ? TODAY_BADGE : cell.inCurrentMonth ? 'text-foreground' : 'text-muted-foreground/55'
                )}
              >
                {first ? `${MONTHS_SHORT[parseIsoDate(cell.iso).getMonth()]} 1` : cell.dayNumber}
              </span>
              <WorkDayChips iso={cell.iso} entries={items} titled={titled} selectedId={selectedId} onOpen={onOpen} />
            </div>
          );
        })}
      </div>
    </section>
  );
};
