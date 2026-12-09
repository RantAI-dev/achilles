import React from 'react';
import { CalendarDays, CircleCheckBig, Stamp, type LucideIcon } from 'lucide-react';
import { cn } from '../../lib/cn';

interface Fact {
  key: string;
  icon: LucideIcon;
  tone: string;
  count: number;
  label: string;
  onOpen: () => void;
}

const plural = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/** The day's counts under the greeting, each coloured by urgency and linking to its module. */
export const HomeSummary: React.FC<{
  todayLabel: string;
  approvals: number;
  dueToday: number;
  meetings: number;
  onOpen: (module: 'approvals' | 'tasks' | 'calendar') => void;
}> = ({ todayLabel, approvals, dueToday, meetings, onOpen }) => {
  const facts: Fact[] = [
    { key: 'approvals', icon: Stamp, tone: 'cal-tone-orange', count: approvals, label: `${plural(approvals, 'approval')} waiting`, onOpen: () => onOpen('approvals') },
    { key: 'tasks', icon: CircleCheckBig, tone: 'cal-tone-red', count: dueToday, label: `${plural(dueToday, 'task')} due today`, onOpen: () => onOpen('tasks') },
    {
      key: 'meetings',
      icon: CalendarDays,
      tone: 'cal-tone-blue',
      count: meetings,
      label: meetings === 0 ? 'No meetings today' : `${plural(meetings, 'meeting')} today`,
      onOpen: () => onOpen('calendar'),
    },
  ];
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 sm:flex-nowrap sm:gap-x-1.5 sm:overflow-hidden">
      <span className="shrink-0">{todayLabel}</span>
      <span aria-hidden="true" className="hidden sm:inline">·</span>
      {facts.map(({ key, icon: Icon, tone, count, label, onOpen: open }, i) => (
        <React.Fragment key={key}>
          {i > 0 && <span aria-hidden="true" className="hidden sm:inline">·</span>}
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
            {label}
          </button>
        </React.Fragment>
      ))}
    </span>
  );
};
