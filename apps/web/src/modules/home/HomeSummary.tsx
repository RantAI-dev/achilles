import React from 'react';
import { CalendarDays, CircleCheckBig, Stamp, type LucideIcon } from 'lucide-react';
import { cn } from '../../lib/cn';

interface Fact {
  key: string;
  icon: LucideIcon;
  tone: string;
  count: number;
  label: string;
  short: string;
  onOpen: () => void;
}

const plural = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/** The day's counts under the greeting, each coloured by urgency and linking to its module. */
export const HomeSummary: React.FC<{
  todayLabel: string;
  approvals: number;
  dueToday: number;
  meetings: number;
  tasksAvailable?: boolean;
  onOpen: (module: 'approvals' | 'tasks' | 'calendar') => void;
}> = ({ todayLabel, approvals, dueToday, meetings, tasksAvailable = true, onOpen }) => {
  const facts: Fact[] = [
    { key: 'approvals', icon: Stamp, tone: 'cal-tone-orange', count: approvals, label: `${plural(approvals, 'approval')} waiting`, short: plural(approvals, 'approval'), onOpen: () => onOpen('approvals') },
    ...(tasksAvailable
      ? [{ key: 'tasks', icon: CircleCheckBig, tone: 'cal-tone-red', count: dueToday, label: `${plural(dueToday, 'task')} due today`, short: `${dueToday} due today`, onOpen: () => onOpen('tasks' as const) }]
      : []),
    {
      key: 'meetings',
      icon: CalendarDays,
      tone: 'cal-tone-blue',
      count: meetings,
      label: meetings === 0 ? 'No meetings today' : `${plural(meetings, 'meeting')} today`,
      short: meetings === 0 ? 'No meetings' : plural(meetings, 'meeting'),
      onOpen: () => onOpen('calendar'),
    },
  ];
  return (
    <span className="flex min-w-0 flex-nowrap items-center gap-x-1.5 overflow-hidden">
      {/* A phone shows the date above the greeting, so this line keeps only the counts. */}
      <span className="shrink-0 max-md:hidden">{todayLabel}</span>
      <span aria-hidden="true" className="hidden md:inline">·</span>
      {facts.map(({ key, icon: Icon, tone, count, label, short, onOpen: open }, i) => (
        <React.Fragment key={key}>
          {i > 0 && <span aria-hidden="true">·</span>}
          <button
            type="button"
            onClick={open}
            className={cn(
              // Zero counts stay in the muted text colour so only what needs attention carries colour.
              count > 0 ? cn(tone, 'font-medium text-[var(--ce-text)]') : 'text-fg-2',
              'inline-flex shrink-0 items-center gap-1 rounded-sm underline-offset-[3px] transition-colors duration-150 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50'
            )}
          >
            <Icon className="h-3.5 w-3.5 shrink-0" style={count > 0 ? { color: 'var(--ce-bar)' } : undefined} aria-hidden="true" />
            <span className="max-md:hidden">{label}</span>
            <span className="md:hidden">{short}</span>
          </button>
        </React.Fragment>
      ))}
    </span>
  );
};
