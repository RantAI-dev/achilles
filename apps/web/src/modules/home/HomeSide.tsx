import React from 'react';
import { CalendarDays, Check, CircleCheck } from 'lucide-react';
import { cn } from '../../lib/cn';
import type { TaskItem } from '../../types/achilles';
import { formatTaskDueDate, isTaskDueToday, isTaskOverdue } from '../../lib/taskDates';
import { HomeCard, HomeEmpty, HomeLink, ROW_BASE } from './homeUi';
import type { ScheduleEvent } from './useHomeSchedule';
import { COLOR_STYLES, TODAY_BADGE } from '../../lib/calendarTone';

interface DueSoonProps {
  tasks: TaskItem[];
  onToggle: (id: string) => void;
  onOpen: (id: string) => void;
  onAll: () => void;
}

export const HomeDueSoon: React.FC<DueSoonProps> = ({ tasks, onToggle, onOpen, onAll }) => (
  <HomeCard title="Due soon" icon={CircleCheck} label="My tasks" action={<HomeLink onClick={onAll}>My tasks</HomeLink>}>
    {tasks.length === 0 ? (
      <HomeEmpty>All tasks completed.</HomeEmpty>
    ) : (
      tasks.map((t) => {
        const overdue = isTaskOverdue(t.dueDate, t.completed, t.status);
        const today = isTaskDueToday(t.dueDate, t.completed, t.status);
        return (
          <div key={t.id} className={cn(ROW_BASE, 'h-11 pr-3')}>
            <button
              type="button"
              role="checkbox"
              aria-checked={t.completed}
              aria-label={`Complete ${t.title}`}
              onClick={() => onToggle(t.id)}
              className={cn(
                'grid h-[18px] w-[18px] shrink-0 place-items-center rounded-full outline-none transition-[background-color,box-shadow,transform,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.88] cursor-pointer focus-visible:ring-2 focus-visible:ring-ring',
                t.completed
                  ? 'bg-ok text-white shadow-none'
                  : 'text-transparent shadow-[inset_0_0_0_1.5px_var(--input)] hover:text-ok hover:shadow-[inset_0_0_0_1.5px_var(--ok)]'
              )}
            >
              <Check className="h-3 w-3" strokeWidth={3} />
            </button>
            <button
              type="button"
              onClick={() => onOpen(t.id)}
              className="min-w-0 flex-1 truncate text-left text-sm text-foreground outline-none cursor-pointer focus-visible:underline"
            >
              {t.title}
            </button>
            {t.dueDate && (
              <span
                className={cn(
                  'shrink-0 text-[12.5px] tabular-nums',
                  overdue ? 'text-destructive' : today ? 'text-foreground' : 'text-fg-2'
                )}
              >
                {formatTaskDueDate(t.dueDate, { completed: t.completed, status: t.status, includeOverduePrefix: true })}
              </span>
            )}
          </div>
        );
      })
    )}
  </HomeCard>
);

/** One event in the Notion Calendar style: pastel block, thick left bar, title and time in the event's hue. */
const EventBlock: React.FC<{ event: ScheduleEvent; onOpen: () => void }> = ({ event, onOpen }) => (
  <button
    type="button"
    onClick={onOpen}
    className={cn(
      COLOR_STYLES[event.color],
      'relative block w-full overflow-hidden rounded-[6px] py-2 pl-3.5 pr-3 text-left outline-none transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.99] cursor-pointer focus-visible:ring-2 focus-visible:ring-ring'
    )}
  >
    <span aria-hidden="true" className="absolute inset-y-0 left-0 w-[3px] bg-[var(--ce-bar)]" />
    <div className="flex min-w-0 items-baseline gap-1.5">
      <span className="truncate text-[13.5px] font-semibold">{event.title}</span>
      <span className="shrink-0 text-[12px] tabular-nums opacity-75">{event.range}</span>
    </div>
    {event.detail && <div className="truncate text-[12px] opacity-75">{event.detail}</div>}
  </button>
);

/** Day header over a group of events. Today carries the red date square, as in Notion Calendar. */
const DayLabel: React.FC<{ label: string; today?: boolean }> = ({ label, today }) => {
  const [wd, day] = label.split(' ');
  return (
    <div className="flex h-6 items-center gap-1.5 text-[13px] font-medium text-fg-2">
      {today ? (
        <>
          <span>Today · {wd}</span>
          <span className={cn('inline-flex h-5 min-w-5 items-center justify-center px-1 text-[12px] font-semibold tabular-nums', TODAY_BADGE)}>
            {day}
          </span>
        </>
      ) : (
        <span>Next · {label}</span>
      )}
    </div>
  );
};

interface ScheduleProps {
  today: ScheduleEvent[];
  /** Today as "Wed 9 Dec", for the day header. */
  todayLabel: string;
  next: ScheduleEvent | null;
  live?: { title: string; onJoin: () => void } | null;
  onOpen: (id: string) => void;
  onAll: () => void;
}

export const HomeSchedule: React.FC<ScheduleProps> = ({ today, todayLabel, next, live, onOpen, onAll }) => (
  <HomeCard title="Schedule" icon={CalendarDays} action={<HomeLink onClick={onAll}>Calendar</HomeLink>}>
    <div className="space-y-2">
      {live && (
        <div className="flex items-center gap-2 text-[13px]">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-destructive" aria-label="Live now" />
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">{live.title}</span>
          <button
            type="button"
            onClick={live.onJoin}
            className="h-7 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground transition-[background-color,transform] duration-150 hover:bg-primary-hover active:scale-[0.97] cursor-pointer"
          >
            Join
          </button>
        </div>
      )}
      {today.length > 0 && (
        <>
          <DayLabel label={todayLabel} today />
          {today.slice(0, 4).map((e) => (
            <EventBlock key={e.id} event={e} onOpen={() => onOpen(e.id)} />
          ))}
        </>
      )}
      {today.length === 0 && <p className="py-1 text-[13px] text-fg-2">Nothing on your calendar today.</p>}
      {next && (
        <div className="space-y-1.5 pt-1">
          <DayLabel label={next.dateLabel} />
          <EventBlock event={next} onOpen={() => onOpen(next.id)} />
        </div>
      )}
    </div>
  </HomeCard>
);
