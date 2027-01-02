import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RoomResponse } from '../../api/clients/calendar';
import { getMonthGridDates, type MonthGridCell } from '../../lib/schedule';
import type { CreateEventPrefill } from '../../store/calendarUiStore';
import type { CompanyHoliday } from '../../types/achilles';
import {
  eventOccursOnDate,
  type CalendarBusyBlock,
  type CalendarViewEvent,
} from './calendarMappers';
import { occurrenceKey } from './calendarOccurrence';
import { segmentOnDate } from './calendarSegments';
import { PhoneAgendaDay, type AgendaEntry } from './PhoneAgendaDay';
import { PhoneEventSheet, type PhoneSheetItem } from './PhoneEventSheet';
import { PhoneWeekStrip } from './PhoneWeekStrip';
import type { FocusRequest } from './useGridScroll';

interface CalendarPhoneAgendaProps {
  weekDates: readonly string[];
  selectedDate: string;
  todayIso: string;
  timeZone: string;
  weekStartsOn: 0 | 1;
  workingDays: readonly number[];
  holidayByDate: ReadonlyMap<string, CompanyHoliday>;
  events: readonly CalendarViewEvent[];
  busyBlocks: readonly CalendarBusyBlock[];
  roomById: ReadonlyMap<string, RoomResponse>;
  nowAtMs: number;
  selectedEventKey: string | null;
  onSelectEventKey: (key: string | null) => void;
  focusRequest: FocusRequest | null;
  onPickDate: (iso: string) => void;
  onOpenCreateModal: (prefill?: CreateEventPrefill) => void;
  onEditEvent: (ev: CalendarViewEvent) => void;
  /** Grows on every press of Today, so Today moves the list even when today is already the chosen day. */
  todayRequest: number;
}

/** The keys match the week grid's popover keys, so a notification focus opens the same event here. */
const eventKey = (ev: CalendarViewEvent) => (ev.isAllDay ? `week-allday-${ev.date}-${occurrenceKey(ev)}` : `week-${occurrenceKey(ev)}`);
const busyKey = (b: CalendarBusyBlock) => `busy-${b.id}`;

const clock = (hour: number) => {
  const minutes = Math.round(hour * 60);
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
};

/**
 * Week and Day on a phone: the week's days in a strip and an agenda list below it, one section per
 * day, like iOS and Notion Calendar on a phone. A tap opens the event in a sheet from the bottom.
 */
export const CalendarPhoneAgenda: React.FC<CalendarPhoneAgendaProps> = ({
  weekDates,
  selectedDate,
  todayIso,
  timeZone,
  weekStartsOn,
  workingDays,
  holidayByDate,
  events,
  busyBlocks,
  roomById,
  nowAtMs,
  selectedEventKey,
  onSelectEventKey,
  focusRequest,
  onPickDate,
  onOpenCreateModal,
  onEditEvent,
  todayRequest,
}) => {
  const [expanded, setExpanded] = useState(false);
  const [activeIso, setActiveIso] = useState(selectedDate);
  const listRef = useRef<HTMLDivElement>(null);
  // A scroll this view started moves the list past other days; those must not take the highlight.
  const steering = useRef(0);

  // A timed event or busy block is listed on every day it covers, like the grid; a day it starts before or ends
  // after shows its own part of the time (00:00 to 01:00 for 23:00 to 01:00).
  const entriesOn = (iso: string) => {
    const out: (AgendaEntry & { at: number })[] = [];
    const add = (range: { startAt: string; endAt: string }, entry: AgendaEntry) => {
      const seg = segmentOnDate(range, iso, timeZone);
      if (!seg) return;
      const cut = seg.continuesBefore || seg.continuesAfter;
      out.push({ ...entry, at: seg.startHour, ...(cut ? { span: { start: clock(seg.startHour), end: clock(seg.endHour) } } : {}) });
    };
    for (const ev of events) {
      if (ev.isAllDay) {
        if (eventOccursOnDate(ev, iso)) out.push({ kind: 'event', key: eventKey(ev), event: ev, at: -1 });
      } else add(ev, { kind: 'event', key: eventKey(ev), event: ev });
    }
    for (const b of busyBlocks) add(b, { kind: 'busy', key: busyKey(b), busy: b });
    return out;
  };

  const days = useMemo(
    () =>
      weekDates.map((iso) => {
        const entries = entriesOn(iso);
        const allDay = entries.filter((e) => e.kind === 'event' && e.event.isAllDay);
        const timed = entries.filter((e) => !(e.kind === 'event' && e.event.isAllDay)).sort((a, b) => a.at - b.at);
        return { iso, allDay, timed };
      }),
    [weekDates, events, busyBlocks, timeZone]
  );

  const monthCells: MonthGridCell[] = useMemo(() => {
    const [y, m] = activeIso.split('-').map(Number);
    return getMonthGridDates(y, m - 1, weekStartsOn);
  }, [activeIso, weekStartsOn]);

  const scrollToDay = (iso: string, smooth: boolean) => {
    const list = listRef.current;
    const head = list?.querySelector<HTMLElement>(`[data-agenda-day="${iso}"]`);
    if (!list || !head) return;
    window.clearTimeout(steering.current);
    // The scroll event of a jump arrives a frame later, so a jump steers for a moment too.
    steering.current = window.setTimeout(() => (steering.current = 0), smooth ? 600 : 100);
    // The section, not its sticky heading: a stuck heading reports where it is stuck.
    list.scrollTo({ top: head.offsetTop, behavior: smooth ? 'smooth' : 'auto' });
    setActiveIso(iso);
  };

  // Open on the picked day; Today, the arrows and a pick in the strip move the list to it. That day stays
  // at the top while the events arrive and push it down, until the person scrolls the list.
  const first = useRef(true);
  const anchor = useRef<string | null>(null);
  useLayoutEffect(() => {
    anchor.current = selectedDate;
    scrollToDay(selectedDate, !first.current);
    first.current = false;
  }, [selectedDate, weekDates, todayRequest]);
  useLayoutEffect(() => {
    if (anchor.current) scrollToDay(anchor.current, false);
  }, [days]);

  // Turning the phone to a wide screen swaps this list for the grid. An event left open here would open its
  // desktop popover beside a block that may be far off screen, and its focus would scroll the whole app.
  const clearSelection = useRef(onSelectEventKey);
  useEffect(() => {
    clearSelection.current = onSelectEventKey;
  });
  useEffect(() => () => clearSelection.current(null), []);

  // A notification focus opens its event; bring its day into view under the sheet.
  useEffect(() => {
    if (!focusRequest) return;
    const day = days.find((d) => [...d.allDay, ...d.timed].some((e) => e.key === focusRequest.key));
    if (day) scrollToDay(day.iso, false);
  }, [focusRequest]);

  const onScroll = () => {
    const list = listRef.current;
    if (!list || steering.current) return;
    anchor.current = null;
    let current = weekDates[0];
    for (const head of list.querySelectorAll<HTMLElement>('[data-agenda-day]')) {
      if (head.offsetTop <= list.scrollTop + 8) current = head.dataset.agendaDay ?? current;
    }
    if (current !== activeIso) setActiveIso(current);
  };

  const sheetItem: PhoneSheetItem | null = useMemo(() => {
    if (!selectedEventKey) return null;
    for (const d of days)
      for (const e of [...d.allDay, ...d.timed])
        if (e.key === selectedEventKey) return e.kind === 'event' ? { kind: 'event', event: e.event } : { kind: 'busy', busy: e.busy };
    return null;
  }, [days, selectedEventKey]);

  const hasItems = (iso: string) => holidayByDate.has(iso) || entriesOn(iso).length > 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      <PhoneWeekStrip
        weekDates={weekDates}
        monthCells={monthCells}
        expanded={expanded}
        onToggle={() => setExpanded((v) => !v)}
        activeIso={activeIso}
        todayIso={todayIso}
        workingDays={workingDays}
        hasItems={hasItems}
        onPick={(iso) => {
          setExpanded(false);
          if (iso === selectedDate) scrollToDay(iso, true);
          else onPickDate(iso);
        }}
      />
      <div
        ref={listRef}
        onScroll={onScroll}
        className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-[calc(var(--phone-tab-clear,0px)+6rem)]"
        data-phone-agenda
      >
        {days.map((d, i) => (
          <PhoneAgendaDay
            key={d.iso}
            fill={i === days.length - 1}
            iso={d.iso}
            todayIso={todayIso}
            timeZone={timeZone}
            nowAtMs={nowAtMs}
            holiday={holidayByDate.get(d.iso)}
            allDay={d.allDay}
            timed={d.timed}
            roomById={roomById}
            onOpen={(key) => onSelectEventKey(key)}
            onAdd={() => onOpenCreateModal({ date: d.iso })}
          />
        ))}
      </div>
      <PhoneEventSheet
        item={sheetItem}
        timeZone={timeZone}
        roomById={roomById}
        onClose={() => onSelectEventKey(null)}
        onEditEvent={onEditEvent}
      />
    </div>
  );
};
