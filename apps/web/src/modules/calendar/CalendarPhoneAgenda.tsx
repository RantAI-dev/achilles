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
}

/** The keys match the week grid's popover keys, so a notification focus opens the same event here. */
const eventKey = (ev: CalendarViewEvent) => (ev.isAllDay ? `week-allday-${ev.date}-${occurrenceKey(ev)}` : `week-${occurrenceKey(ev)}`);
const busyKey = (b: CalendarBusyBlock) => `busy-${b.id}`;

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
}) => {
  const [expanded, setExpanded] = useState(false);
  const [activeIso, setActiveIso] = useState(selectedDate);
  const listRef = useRef<HTMLDivElement>(null);
  // A scroll this view started moves the list past other days; those must not take the highlight.
  const steering = useRef(0);

  const days = useMemo(
    () =>
      weekDates.map((iso) => {
        const entries: AgendaEntry[] = [
          ...events.filter((ev) => eventOccursOnDate(ev, iso)).map((ev) => ({ kind: 'event' as const, key: eventKey(ev), event: ev })),
          ...busyBlocks.filter((b) => b.date === iso).map((b) => ({ kind: 'busy' as const, key: busyKey(b), busy: b })),
        ];
        const at = (e: AgendaEntry) => Date.parse(e.kind === 'event' ? e.event.startAt : e.busy.startAt);
        const allDay = entries.filter((e) => e.kind === 'event' && e.event.isAllDay);
        const timed = entries.filter((e) => !(e.kind === 'event' && e.event.isAllDay)).sort((a, b) => at(a) - at(b));
        return { iso, allDay, timed };
      }),
    [weekDates, events, busyBlocks]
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
    steering.current = window.setTimeout(() => (steering.current = 0), smooth ? 600 : 0);
    // The section, not its sticky heading: a stuck heading reports where it is stuck.
    list.scrollTo({ top: head.offsetTop, behavior: smooth ? 'smooth' : 'auto' });
    setActiveIso(iso);
  };

  // Open on the picked day; Today, the arrows and a pick in the strip move the list to it.
  const first = useRef(true);
  useLayoutEffect(() => {
    scrollToDay(selectedDate, !first.current);
    first.current = false;
  }, [selectedDate, weekDates]);

  // A notification focus opens its event; bring its day into view under the sheet.
  useEffect(() => {
    if (!focusRequest) return;
    const day = days.find((d) => [...d.allDay, ...d.timed].some((e) => e.key === focusRequest.key));
    if (day) scrollToDay(day.iso, false);
  }, [focusRequest]);

  const onScroll = () => {
    const list = listRef.current;
    if (!list || steering.current) return;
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

  const hasItems = (iso: string) =>
    holidayByDate.has(iso) || busyBlocks.some((b) => b.date === iso) || events.some((ev) => eventOccursOnDate(ev, iso));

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
        {days.map((d) => (
          <PhoneAgendaDay
            key={d.iso}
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
