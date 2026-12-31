import React, { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { TODAY_BADGE } from '../../lib/calendarTone';
import { cn } from '../../lib/cn';
import { addMonths, formatMonthYear, formatShortDate, getMonthGridDates, parseIsoDate } from '../../lib/schedule';
import { WORKSPACE_TODAY_ISO } from '../../lib/taskDates';
import type { TaskItem } from '../../types/achilles';
import { workTone } from './TaskTimeline';

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export interface WorkMonthCalendarProps {
  tasks: TaskItem[];
  selectedId: string | null;
  onOpen: (id: string) => void;
}

/**
 * Work on its due dates, as a month in the Notion Calendar style: pastel chips in the status tone,
 * today as a red square. The grid fills the panel; the columns narrow instead of scrolling sideways.
 */
export const WorkMonthCalendar: React.FC<WorkMonthCalendarProps> = ({ tasks, selectedId, onOpen }) => {
  const [anchor, setAnchor] = useState(WORKSPACE_TODAY_ISO);
  const cells = useMemo(() => {
    const date = parseIsoDate(anchor);
    return getMonthGridDates(date.getFullYear(), date.getMonth(), 1);
  }, [anchor]);
  const byDay = useMemo(() => {
    const map = new Map<string, TaskItem[]>();
    for (const task of tasks) {
      if (!task.dueDate) continue;
      map.set(task.dueDate, [...(map.get(task.dueDate) ?? []), task]);
    }
    return map;
  }, [tasks]);
  const undated = tasks.filter((t) => !t.dueDate).length;

  return (
    <section aria-label={`Work in ${formatMonthYear(anchor)}`} className="flex h-full min-h-0 flex-col">
      <div className="flex h-12 shrink-0 items-center gap-1">
        <h2 className="mr-auto text-[15px] font-semibold tracking-[-0.01em] text-foreground">{formatMonthYear(anchor)}</h2>
        {undated > 0 && <span className="mr-2 text-xs text-fg-3">{undated} without a due date</span>}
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
      <div className="grid min-h-0 flex-1 grid-cols-7" style={{ gridTemplateRows: `repeat(${cells.length / 7}, minmax(104px, 1fr))` }}>
        {cells.map((cell) => {
          const items = byDay.get(cell.iso) ?? [];
          const first = cell.dayNumber === 1;
          return (
            <div
              key={cell.iso}
              aria-label={`${formatShortDate(cell.iso)}, ${items.length} due`}
              role="group"
              className={cn(
                'flex min-w-0 flex-col gap-px border-b border-r border-border p-1.5 [&:nth-child(7n)]:border-r-0',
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
              {items.map((task) => {
                const done = task.completed || task.status === 'done';
                return (
                  <button
                    key={task.id}
                    type="button"
                    onClick={() => onOpen(task.id)}
                    className={cn(
                      workTone(task),
                      'flex h-6 min-w-0 shrink-0 items-center gap-1.5 rounded-[5px] bg-[var(--ce-bg)] pl-1 pr-1.5 text-left text-xs font-medium text-[var(--ce-text)] transition-colors duration-150 hover:bg-[var(--ce-bg-hover)] cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                      selectedId === task.id && 'ring-2 ring-[var(--ce-bar)]'
                    )}
                  >
                    <span className="h-3.5 w-[3px] shrink-0 rounded-full bg-[var(--ce-bar)]" aria-hidden="true" />
                    <span className={cn('truncate', done && 'line-through opacity-70')}>{task.title}</span>
                  </button>
                );
              })}
            </div>
          );
        })}
      </div>
    </section>
  );
};
