import React from 'react';
import { CalendarDays, CircleCheck, Lock } from 'lucide-react';
import { cn } from '../../lib/cn';
import { CompleteCheck } from '../../components/ui/CompleteCheck';
import { formatTaskDueDate, isTaskDueToday, isTaskOverdue } from '../../lib/taskDates';
import { HomeCard, HomeLink, ROW_BASE } from './homeUi';
import type { ScheduleEvent } from './useHomeSchedule';
import type { HomeWorkItem, HomeWorkStatus } from './useHomeWork';
import { COLOR_BAR, COLOR_STYLES } from '../../lib/calendarTone';
import { CancelledEventBadge } from '../calendar/CancelledEventBadge';

interface DueSoonProps {
  tasks: HomeWorkItem[];
  status: HomeWorkStatus;
  canCompleteInline: boolean;
  onComplete: (id: string) => void;
  onOpen: (id: string) => void;
  onAll: () => void;
  onRetry: () => void;
  hasNextPage: boolean;
  onLoadMore: () => void;
  loadingMore: boolean;
  focusActive: boolean;
  focusName: string | null;
  onClearFocus: () => void;
  todayIso: string;
}

export const HomeDueSoon: React.FC<DueSoonProps> = ({
  tasks,
  status,
  canCompleteInline,
  onComplete,
  onOpen,
  onAll,
  onRetry,
  hasNextPage,
  onLoadMore,
  loadingMore,
  focusActive,
  focusName,
  onClearFocus,
  todayIso,
}) => (
  <HomeCard title="Due soon" icon={CircleCheck} label="My tasks" action={<HomeLink onClick={onAll}>My tasks</HomeLink>}>
    {status === 'loading' ? (
      <div role="status" aria-busy="true" aria-label="Loading work" className="space-y-2 py-1">
        {[0, 1, 2].map((row) => (
          <div key={row} className="flex h-9 items-center gap-3">
            <span className="h-4 w-4 shrink-0 animate-pulse rounded bg-muted" aria-hidden="true" />
            <span className="h-3.5 w-2/3 animate-pulse rounded bg-muted" aria-hidden="true" />
          </div>
        ))}
      </div>
    ) : status === 'denied' || status === 'hidden' ? (
      <p role="alert" className="flex items-start gap-2 pb-2 pt-1 text-[13px] text-fg-2">
        <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        {status === 'denied' ? 'Work isn’t available to you.' : 'Work isn’t available in this workspace.'}
      </p>
    ) : status === 'error' ? (
      <div role="alert" className="flex flex-wrap items-center justify-between gap-2 pb-2 pt-1 text-[13px] text-fg-2">
        <span>Work couldn’t be loaded.</span>
        <button
          type="button"
          onClick={onRetry}
          className="h-7 rounded-md px-2 text-xs font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
        >
          Retry
        </button>
      </div>
    ) : tasks.length === 0 ? (
      <div className="flex flex-wrap items-center gap-2 pb-2 pt-1 text-[13px] text-fg-2">
        <span>
          {focusActive
            ? focusName
              ? `No open tasks in ${focusName}.`
              : 'No open tasks match this focus.'
            : 'All tasks completed.'}
        </span>
        {focusActive ? (
          <button
            type="button"
            onClick={onClearFocus}
            className="text-xs font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          >
            Clear focus
          </button>
        ) : null}
      </div>
    ) : (
      <>
        {tasks.map((t) => {
          const overdue = isTaskOverdue(t.dueDate, t.completed, t.status, todayIso);
          const today = isTaskDueToday(t.dueDate, t.completed, t.status, todayIso);
          return (
            <div key={t.id} className={cn(ROW_BASE, 'h-11 pr-3')}>
              {canCompleteInline ? (
                <CompleteCheck
                  checked={t.completed}
                  label={t.title}
                  onToggle={() => onComplete(t.id)}
                  className="-ml-[3px]"
                />
              ) : null}
              <button
                type="button"
                onClick={() => onOpen(t.id)}
                className="h-6 min-w-0 flex-1 truncate text-left text-sm text-foreground outline-none cursor-pointer focus-visible:underline"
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
                  {formatTaskDueDate(t.dueDate, { completed: t.completed, status: t.status, includeOverduePrefix: true, todayIso })}
                </span>
              )}
            </div>
          );
        })}
        {hasNextPage ? (
          <div className="pt-1">
            <button
              type="button"
              onClick={onLoadMore}
              disabled={loadingMore}
              className="h-7 rounded-md px-2 text-xs font-medium text-fg-2 outline-none hover:bg-hover hover:text-foreground disabled:opacity-60 focus-visible:ring-2 focus-visible:ring-ring"
            >
              {loadingMore ? 'Loading…' : 'Load more'}
            </button>
          </div>
        ) : null}
      </>
    )}
  </HomeCard>
);

/** Minutes since the epoch for a wire instant. */
const minutesOf = (iso: string) => Math.floor(Date.parse(iso) / 60000);

/** The current minute, refreshed every 30 s so countdowns and the live bar stay true. */
function useNowMinute(): number {
  const [now, setNow] = React.useState(() => Math.floor(Date.now() / 60000));
  React.useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 60000)), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/** "In 1 h 20 min", "In 5 min", or "Starting now". */
function countdown(mins: number): string {
  if (mins < 1) return 'Starting now';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `In ${h ? `${h} h ` : ''}${h && !m ? '' : `${m} min`}`.trim();
}

const EASE = 'ease-[cubic-bezier(0.23,1,0.32,1)]';

interface Focus {
  key: string;
  title: string;
  detail: string;
  color: ScheduleEvent['color'] | null;
  /** Top line of the card: "Now · ends 12:15", "In 40 min · 14:00", "Mon 14 Dec · 10:00–11:00". */
  when: string;
  live: boolean;
  /** Share of a live event already gone, 0–1. */
  progress: number;
  meetingId: string | null;
  eventId: string | null;
}

/** The one thing the user has to be at next: filled with the event's colour while it runs. */
const FocusCard: React.FC<{ focus: Focus; cancelled?: boolean; onOpen: () => void; onJoin: () => void }> = ({
  focus,
  cancelled = false,
  onOpen,
  onJoin,
}) => {
  const [shown, setShown] = React.useState(0);
  // Start the live bar at zero so it grows into place once, then follows the clock.
  React.useEffect(() => {
    const id = requestAnimationFrame(() => setShown(focus.progress));
    return () => cancelAnimationFrame(id);
  }, [focus.progress]);
  const tone = COLOR_STYLES[focus.color ?? 'blue'];
  return (
    <div
      className={cn(
        tone,
        'relative overflow-hidden rounded-[12px] px-3.5 pb-3 pt-3.5 transition-colors duration-200',
        EASE,
        focus.live ? 'bg-[var(--ce-bar)] text-white hover:bg-[var(--ce-bar)]' : 'hover:bg-[var(--ce-bg)]'
      )}
    >
      <div className={cn('flex items-center gap-1.5 text-[12px] font-semibold tabular-nums', focus.live ? 'text-white' : 'text-[var(--ce-text)]')}>
        {focus.live && <span aria-hidden="true" className="h-[7px] w-[7px] animate-pulse rounded-full bg-current motion-reduce:animate-none" />}
        {focus.when}
        {cancelled && <CancelledEventBadge wordAlways className="shrink-0" />}
      </div>
      <h3 className={cn('mt-1.5 truncate text-[17px] font-semibold leading-[22px] tracking-[-0.01em]', focus.live ? 'text-white' : 'text-foreground')}>
        {focus.title}
      </h3>
      {focus.detail && <div className={cn('mt-0.5 truncate text-[12.5px]', focus.live ? 'text-white/85' : 'text-fg-2')}>{focus.detail}</div>}
      <div className="mt-3 flex items-center gap-2">
        {focus.meetingId ? (
          <button
            type="button"
            onClick={onJoin}
            className={cn(
              'h-8 rounded-md px-3 text-[12.5px] font-semibold outline-none transition-[transform,opacity,background-color] duration-150 active:scale-[0.97] cursor-pointer focus-visible:ring-2 focus-visible:ring-ring',
              EASE,
              focus.live ? 'bg-white text-[var(--ce-text-light)] hover:opacity-90' : 'bg-primary text-primary-foreground hover:bg-primary-hover'
            )}
          >
            Join meeting
          </button>
        ) : null}
        {focus.eventId && (
          <button
            type="button"
            onClick={onOpen}
            className={cn(
              'h-8 rounded-md px-3 text-[12.5px] font-medium outline-none transition-[transform,background-color] duration-150 active:scale-[0.97] cursor-pointer focus-visible:ring-2 focus-visible:ring-ring',
              EASE,
              focus.meetingId
                ? focus.live
                  ? 'text-white/85 hover:bg-white/15'
                  : 'text-fg-2 hover:bg-white/55 dark:hover:bg-white/10'
                : focus.live
                  ? 'bg-white font-semibold text-[var(--ce-text-light)] hover:opacity-90'
                  : 'bg-primary text-primary-foreground hover:bg-primary-hover'
            )}
          >
            {focus.meetingId ? 'Details' : 'Open'}
          </button>
        )}
      </div>
      {focus.live && (
        <span
          aria-hidden="true"
          className={cn('absolute bottom-0 left-0 h-[3px] w-full origin-left bg-white/45 transition-transform duration-500 motion-reduce:transition-none', EASE)}
          style={{ transform: `scaleX(${shown})` }}
        />
      )}
    </div>
  );
};

interface ScheduleProps {
  today: ScheduleEvent[];
  /** The caller's events after today, soonest first. */
  upcoming: ScheduleEvent[];
  /** The meetings running right now, from the Meetings module. */
  liveMeetings?: readonly { id: string; title: string }[] | null;
  onOpen: (id: string) => void;
  onJoin: (meetingId: string) => void;
  onAll: () => void;
}

/**
 * "Up next": one card for the thing the user has to be at next (live, later today, or the next
 * day with something on), then the rest as quiet one-line rows.
 */
export const HomeSchedule: React.FC<ScheduleProps> = ({ today, upcoming, liveMeetings, onOpen, onJoin, onAll }) => {
  const now = useNowMinute();
  const liveList = liveMeetings ?? [];
  const liveIds = new Set(liveList.map((m) => m.id));
  const timed = today.filter((e) => !e.isAllDay);
  const isLive = (e: ScheduleEvent) => !e.isAllDay && minutesOf(e.startAt) <= now && now < minutesOf(e.endAt);
  const isPast = (e: ScheduleEvent) => !e.isAllDay && minutesOf(e.endAt) <= now;

  let focusEvent: ScheduleEvent | null = null;
  let focus: Focus | null = null;
  // A cancelled event whose meeting is live still focuses the card: the meeting runs on until it
  // ends. The clock-only branch below stays uncancelled-only, so a cancelled event in its slot
  // with no live meeting never poses as live. Several of today's occurrences can share one
  // meeting, so the one that stands is preferred over the cancelled one.
  const liveEvent =
    (liveList.length > 0 &&
      (timed.find((e) => !e.cancelledAt && e.meetingId !== null && liveIds.has(e.meetingId)) ||
        timed.find((e) => e.meetingId !== null && liveIds.has(e.meetingId)))) ||
    timed.find((e) => !e.cancelledAt && isLive(e)) ||
    null;
  if (liveEvent) {
    const start = minutesOf(liveEvent.startAt);
    const end = minutesOf(liveEvent.endAt);
    focusEvent = liveEvent;
    focus = {
      key: liveEvent.id,
      title: liveEvent.title,
      detail: liveEvent.detail,
      color: liveEvent.color,
      when: `Now · ends ${liveEvent.range.split('–')[1] ?? ''}`,
      live: true,
      progress: Math.min(1, Math.max(0, (now - start) / Math.max(1, end - start))),
      meetingId: liveEvent.meetingId,
      eventId: liveEvent.id,
    };
  } else if (liveList.length > 0) {
    const live = liveList[0];
    focus = { key: live.id, title: live.title, detail: 'Meeting', color: null, when: 'Now', live: true, progress: 0, meetingId: live.id, eventId: null };
  } else {
    const later = timed.find((e) => !e.cancelledAt && minutesOf(e.endAt) > now);
    if (later) {
      focusEvent = later;
      focus = {
        key: later.id,
        title: later.title,
        detail: later.detail,
        color: later.color,
        when: `${countdown(minutesOf(later.startAt) - now)} · ${later.startTime}`,
        live: false,
        progress: 0,
        meetingId: later.meetingId,
        eventId: later.id,
      };
    } else if (upcoming.find((e) => !e.cancelledAt)) {
      const next = upcoming.find((e) => !e.cancelledAt)!;
      focusEvent = next;
      focus = {
        key: next.id,
        title: next.title,
        detail: next.detail,
        color: next.color,
        when: `${next.dateLabel} · ${next.range}`,
        live: false,
        progress: 0,
        meetingId: next.meetingId,
        eventId: next.id,
      };
    }
  }

  // Live meetings the focus card does not already offer get their own Join row below it, and
  // their calendar events stay out of the rows so each live meeting appears exactly once.
  const focusMeetingId = focus?.meetingId ?? null;
  const extraLive = liveList.filter((m) => m.id !== focusMeetingId);
  const extraLiveIds = new Set(extraLive.map((m) => m.id));
  const rows = [...today.map((e) => ({ e, isToday: true })), ...upcoming.map((e) => ({ e, isToday: false }))]
    .filter(({ e }) => e !== focusEvent && !(e.meetingId !== null && extraLiveIds.has(e.meetingId)))
    .slice(0, 4);
  const freeToday = today.length === 0 && liveList.length === 0;

  return (
    <HomeCard title="Up next" icon={CalendarDays} action={<HomeLink onClick={onAll}>Calendar</HomeLink>}>
      {freeToday && focus && <p className="mb-2 text-[12.5px] text-fg-2">Nothing today · next up</p>}
      {focus ? (
        <FocusCard
          key={focus.key}
          focus={focus}
          cancelled={focusEvent?.cancelledAt != null}
          onOpen={() => focus.eventId && onOpen(focus.eventId)}
          onJoin={() => focus.meetingId && onJoin(focus.meetingId)}
        />
      ) : (
        <p className="py-1 text-[13px] text-fg-2">Nothing on your calendar for the next two weeks.</p>
      )}
      {extraLive.length > 0 && (
        <div className="mt-2.5">
          {extraLive.map((m) => (
            <div key={m.id} className={cn(ROW_BASE, 'h-9 pr-1.5')}>
              <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-rose-500" />
              <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">{m.title}</span>
              <span className="shrink-0 text-[12px] tabular-nums text-fg-2">Live now</span>
              <button
                type="button"
                onClick={() => onJoin(m.id)}
                aria-label={`Join ${m.title} meeting`}
                className="h-7 shrink-0 cursor-pointer rounded-md bg-primary px-2.5 text-[12px] font-semibold text-primary-foreground outline-none transition-[transform,opacity] duration-150 hover:bg-primary-hover active:scale-[0.97] focus-visible:ring-2 focus-visible:ring-ring"
              >
                Join
              </button>
            </div>
          ))}
        </div>
      )}
      {rows.length > 0 && (
        <div className="mt-2.5">
          {rows.map(({ e, isToday }) => {
            const past = isToday && isPast(e);
            return (
              <button
                key={e.id}
                type="button"
                onClick={() => onOpen(e.id)}
                className={cn(ROW_BASE, 'h-9 w-[calc(100%+16px)] cursor-pointer text-left outline-none focus-visible:ring-2 focus-visible:ring-ring')}
              >
                <span aria-hidden="true" className={cn(COLOR_BAR[e.color], 'h-4 w-[3px] shrink-0 rounded-full', past && 'opacity-50')} />
                <span
                  className={cn(
                    'min-w-0 flex-1 truncate text-[13px]',
                    e.cancelledAt
                      ? 'text-fg-3 line-through decoration-muted-foreground'
                      : past
                        ? 'text-fg-3 line-through decoration-border'
                        : 'text-foreground'
                  )}
                >
                  {e.title}
                </span>
                {e.cancelledAt && <CancelledEventBadge wordAlways className="shrink-0" />}
                <span className="shrink-0 text-[12px] tabular-nums text-fg-2">
                  {isToday ? e.startTime : `${e.dateLabel.split(' ')[0]} · ${e.startTime}`}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </HomeCard>
  );
};
