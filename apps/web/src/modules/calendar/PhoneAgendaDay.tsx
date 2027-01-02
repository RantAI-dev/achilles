import React from 'react';
import { Lock, Video } from 'lucide-react';
import type { RoomResponse } from '../../api/clients/calendar';
import { achillesConferenceOf } from '../../api/queries/useCalendar';
import { useAccess } from '../../api/AccessProvider';
import { cn } from '../../lib/cn';
import { COLOR_BAR, COLOR_STYLES, TONE_BLOCK, TONE_BLOCK_NOW, TONE_OF, toneClass } from '../../lib/calendarTone';
import { useAchilles } from '../../store/AchillesContext';
import type { CompanyHoliday } from '../../types/achilles';
import { formatInstantRange, type CalendarBusyBlock, type CalendarViewEvent } from './calendarMappers';
import { CancelledEventBadge } from './CancelledEventBadge';
import { CANCELLED_CHIP_CLASS, isCancelledEvent } from './cancelledEvent';
import { SeriesMark } from './SeriesMark';

/** `span` is set on a day that an event starts before or ends after: that day's part of its time. */
type DaySpan = { span?: { start: string; end: string } };
export type AgendaEntry =
  | ({ kind: 'event'; key: string; event: CalendarViewEvent } & DaySpan)
  | ({ kind: 'busy'; key: string; busy: CalendarBusyBlock } & DaySpan);

interface PhoneAgendaDayProps {
  iso: string;
  todayIso: string;
  timeZone: string;
  nowAtMs: number;
  holiday: CompanyHoliday | undefined;
  allDay: readonly AgendaEntry[];
  timed: readonly AgendaEntry[];
  roomById: ReadonlyMap<string, RoomResponse>;
  onOpen: (key: string) => void;
  onAdd: () => void;
  /** The last day fills the list, so it too can scroll up to the top and take the strip's mark. */
  fill?: boolean;
}

const day = (iso: string, opts: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat('en-GB', { ...opts, timeZone: 'UTC' }).format(new Date(`${iso}T00:00:00Z`));

const nowLabel = (ms: number, timeZone: string) =>
  new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone }).format(ms);

/** One day of the phone agenda: a sticky heading, the all-day chips, then the timed rows with a Now line among them. */
export const PhoneAgendaDay: React.FC<PhoneAgendaDayProps> = ({
  iso,
  todayIso,
  timeZone,
  nowAtMs,
  holiday,
  allDay,
  timed,
  roomById,
  onOpen,
  onAdd,
  fill,
}) => {
  const isToday = iso === todayIso;
  const startOf = (e: AgendaEntry) => Date.parse(e.kind === 'event' ? e.event.startAt : e.busy.startAt);
  const endOf = (e: AgendaEntry) => Date.parse(e.kind === 'event' ? e.event.endAt : e.busy.endAt);
  // Today, the Now line goes before the first row that has not started, unless a row is running now.
  // A cancelled event is not running, so its time keeps the line.
  const live = (e: AgendaEntry) => e.kind === 'busy' || !isCancelledEvent(e.event);
  const running = isToday && timed.some((e) => live(e) && startOf(e) <= nowAtMs && nowAtMs < endOf(e));
  const nowBefore = isToday && !running ? timed.findIndex((e) => startOf(e) > nowAtMs) : -1;
  const empty = !holiday && allDay.length === 0 && timed.length === 0;
  const nowLine = (
    <div className="flex items-center gap-2 px-1 pt-0.5 pb-2.5 text-xs text-muted-foreground tabular-nums" data-agenda-now>
      <span className="h-px flex-1 bg-border" />
      Now · {nowLabel(nowAtMs, timeZone)}
      <span className="h-px flex-1 bg-border" />
    </div>
  );

  return (
    <section data-agenda-day={iso} className={fill ? 'min-h-full' : undefined} aria-label={isToday ? 'Today' : day(iso, { weekday: 'long', day: 'numeric', month: 'long' })}>
      <h3
        className={cn(
          'sticky top-0 z-[2] flex items-center justify-between bg-background pt-[18px] pb-2 text-[13px] font-semibold',
          isToday ? 'text-[var(--cal-today)]' : 'text-muted-foreground'
        )}
      >
        {isToday ? 'Today' : day(iso, { weekday: 'long' })}
        <span className="font-medium text-muted-foreground/80 tabular-nums">{day(iso, { day: 'numeric', month: 'short' })}</span>
      </h3>

      {holiday && (
        <div className={cn(toneClass(holiday.kind === 'public' ? 'red' : 'yellow'), 'mb-2 flex h-7 items-center rounded-lg bg-[var(--ce-bg)] px-2.5 text-[13px] font-medium text-[var(--ce-text)]')}>
          {holiday.name}
        </div>
      )}
      {allDay.map((e) => {
        if (e.kind !== 'event') return null;
        const cancelled = isCancelledEvent(e.event);
        return (
          <button
            key={e.key}
            type="button"
            onClick={() => onOpen(e.key)}
            className={cn(
              'mb-2 flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-left text-[13px] font-medium transition-transform duration-150 active:scale-[0.98]',
              cancelled ? CANCELLED_CHIP_CLASS : COLOR_STYLES[e.event.color]
            )}
          >
            <span className={cn('truncate', cancelled && 'line-through decoration-muted-foreground')}>
              <SeriesMark row={e.event} />
              {e.event.title}
            </span>
            {cancelled && <CancelledEventBadge wordAlways />}
          </button>
        );
      })}

      {empty && (
        <button type="button" onClick={onAdd} className="block w-full cursor-pointer pt-1 pb-2 text-left text-[13px] text-muted-foreground">
          Nothing planned · <span className="underline underline-offset-2">Add an event</span>
        </button>
      )}

      {timed.map((e, i) => (
        <React.Fragment key={e.key}>
          {i === nowBefore && nowLine}
          <AgendaRow entry={e} timeZone={timeZone} nowAtMs={nowAtMs} roomById={roomById} onOpen={onOpen} />
        </React.Fragment>
      ))}
      {isToday && !running && timed.length > 0 && nowBefore === -1 && nowLine}
    </section>
  );
};

const AgendaRow: React.FC<{
  entry: AgendaEntry;
  timeZone: string;
  nowAtMs: number;
  roomById: ReadonlyMap<string, RoomResponse>;
  onOpen: (key: string) => void;
}> = ({ entry, timeZone, nowAtMs, roomById, onOpen }) => {
  const { setActiveModule, setActiveMeetingId } = useAchilles();
  const { canAccess } = useAccess();
  const ev = entry.kind === 'event' ? entry.event : null;
  const busy = entry.kind === 'busy' ? entry.busy : null;
  const startAt = ev ? ev.startAt : busy!.startAt;
  const endAt = ev ? ev.endAt : busy!.endAt;
  const range = formatInstantRange(startAt, endAt, timeZone);
  const [start, end] = entry.span ? [entry.span.start, entry.span.end] : range.split('–');
  const cancelled = ev ? isCancelledEvent(ev) : false;
  const now = !cancelled && Date.parse(startAt) <= nowAtMs && nowAtMs < Date.parse(endAt);
  const past = Date.parse(endAt) <= nowAtMs;
  const room = ev?.roomId ? roomById.get(ev.roomId) : undefined;
  const people = ev ? ev.attendees.length : 0;
  const conf = ev && !cancelled ? achillesConferenceOf(ev.conference) : null;
  const canJoin = now && conf !== null && canAccess('meetings');
  const sub = busy
    ? busy.ownerDisplayName
    : [room?.name.split(' · ')[0], people > 1 ? `${people} people` : 'Just you'].filter(Boolean).join(' · ');

  return (
    <div className="relative mb-2">
      <button
        type="button"
        onClick={() => onOpen(entry.key)}
        className={cn(
          'relative flex w-full cursor-pointer items-stretch gap-3 overflow-hidden rounded-[14px] py-2.5 pr-3 pl-3 text-left transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98]',
          busy
            ? `${toneClass('gray')} ${TONE_BLOCK}`
            : cancelled
              ? CANCELLED_CHIP_CLASS
              : now
                ? `${COLOR_BAR[ev!.color]} ${TONE_BLOCK_NOW}`
                : COLOR_STYLES[ev!.color],
          past && !now && 'opacity-55',
          canJoin && 'pr-24'
        )}
      >
        {/* Only a filled event row needs the white bar; a busy block stays light while it runs. */}
        <span aria-hidden="true" className={cn('w-1 shrink-0 rounded-full', now && ev ? 'bg-white/70' : 'bg-[var(--ce-bar)]')} />
        {/* The visible text names the row, so a screen reader hears the time, the title, Cancelled and the room. */}
        <span className="w-11 shrink-0 text-[13px] leading-tight font-medium tabular-nums">
          {start}
          <span className="sr-only"> to </span>
          <span className="block font-normal opacity-75">{end}</span>
        </span>
        <span className="min-w-0 flex-1">
          <span className={cn('flex items-center gap-1.5 text-[15px] font-semibold', cancelled && 'line-through decoration-muted-foreground')}>
            {busy && <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden />}
            <span className="truncate">
              {ev && <SeriesMark row={ev} />}
              {busy ? 'Busy' : ev!.title}
            </span>
            {cancelled && <CancelledEventBadge wordAlways />}
          </span>
          <span className="block truncate text-[13px] opacity-85">{sub}</span>
        </span>
      </button>
      {canJoin && conf && (
        <button
          type="button"
          onClick={() => {
            setActiveMeetingId(conf.meetingId);
            setActiveModule('meetings');
          }}
          className={`${toneClass(TONE_OF[ev!.color])} absolute top-1/2 right-3 inline-flex h-[30px] -translate-y-1/2 cursor-pointer items-center gap-1.5 rounded-full bg-white px-3 text-[13px] font-semibold text-[var(--ce-now)] transition-transform duration-150 active:scale-[0.96]`}
        >
          <Video className="h-[15px] w-[15px]" aria-hidden />
          Join
        </button>
      )}
    </div>
  );
};
