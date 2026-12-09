import React from 'react';
import { CalendarDays, Check, CircleCheck } from 'lucide-react';
import { cn } from '../../lib/cn';
import type { TaskItem } from '../../types/achilles';
import { formatTaskDueDate, isTaskDueToday, isTaskOverdue } from '../../lib/taskDates';
import { HomeCard, HomeEmpty, HomeLink, ROW_BASE } from './homeUi';
import type { ScheduleEvent } from './useHomeSchedule';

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

const EventBlock: React.FC<{ event: ScheduleEvent; prefix?: string; onOpen: () => void }> = ({ event, prefix, onOpen }) => (
  <button
    type="button"
    onClick={onOpen}
    className="block w-full rounded-[10px] bg-ev-bg px-3 py-2.5 text-left shadow-[inset_3px_0_0_var(--ev-bar)] outline-none transition-[filter,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:brightness-[0.97] active:scale-[0.99] cursor-pointer focus-visible:ring-2 focus-visible:ring-ring"
  >
    <div className="truncate text-[12.5px] tabular-nums text-fg-2">
      {prefix ? `${prefix} · ` : ''}
      {prefix ? `${event.dateLabel}, ` : ''}
      {event.range}
    </div>
    <div className="truncate text-sm font-medium text-ev-text">{event.title}</div>
    {event.detail && <div className="truncate text-[12.5px] text-fg-2">{event.detail}</div>}
  </button>
);

interface ScheduleProps {
  today: ScheduleEvent[];
  next: ScheduleEvent | null;
  live?: { title: string; onJoin: () => void } | null;
  onOpen: (id: string) => void;
  onAll: () => void;
}

export const HomeSchedule: React.FC<ScheduleProps> = ({ today, next, live, onOpen, onAll }) => (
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
      {today.length === 0 ? (
        <p className="py-1 text-[13px] text-fg-2">Nothing on your calendar today.</p>
      ) : (
        today.slice(0, 4).map((e) => <EventBlock key={e.id} event={e} onOpen={() => onOpen(e.id)} />)
      )}
      {next && <EventBlock event={next} prefix="Next" onOpen={() => onOpen(next.id)} />}
    </div>
  </HomeCard>
);
