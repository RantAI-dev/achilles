import {
  MAX_WINDOW_DAYS,
  type EventAttendeeResponse,
  type EventResponse,
  type FreeBusyUserEntryResponse,
  type RoomTimelineEntryResponse,
} from '../../api/clients/calendar';
import type { CalendarWindow } from '../../api/queries/useCalendar';
import { addDays, formatHour, type MonthGridCell } from '../../lib/schedule';
import { instantToWallClock, startOfDayInstant, toWireInstant } from '../../lib/zonedTime';
import type { CalendarEvent, CalendarLayer, CalendarViewMode } from '../../types/achilles';

export type CalendarEventColor = CalendarEvent['color'];

export const LAYER_COLOR_MAP: Record<CalendarLayer, CalendarEventColor> = {
  personal: 'emerald',
  team: 'blue',
  rooms: 'amber',
};

const VALID_COLORS = new Set<CalendarEventColor>(['blue', 'emerald', 'amber', 'sky']);
const DAY_MS = 86_400_000;

export interface CalendarViewEvent {
  id: string;
  title: string;
  description: string;
  location: string;
  layer: CalendarLayer;
  color: CalendarEventColor;
  date: string;
  endDate: string;
  startHour: number;
  durationHours: number;
  isAllDay: boolean;
  startAt: string;
  endAt: string;
  startOn: string | null;
  endOn: string | null;
  startLocal: string | null;
  timeZone: string | null;
  durationMinutes: number | null;
  organizerId: string;
  organizerDisplayName: string;
  roomId: string | null;
  teamId: string | null;
  attendees: EventAttendeeResponse[];
  kind: string;
  showAs: string;
  visibility: string;
  conference: unknown;
  agendaDocId: string | null;
  rrule: string | null;
  seriesId: string | null;
  recurrenceInstanceStart: string | null;
  reminderMinutes: number | null;
  cancelledAt: string | null;
  cancelledById: string | null;
  cancelledByDisplayName: string | null;
}

export interface CalendarBusyBlock {
  id: string;
  ownerId: string;
  ownerDisplayName: string;
  showAs: string;
  date: string;
  startHour: number;
  durationHours: number;
  startAt: string;
  endAt: string;
}

export interface CalendarRoomBooking {
  id: string;
  roomId: string;
  eventId: string | null;
  title: string | null;
  bookedById: string;
  bookedByDisplayName: string;
  date: string;
  startHour: number;
  durationHours: number;
  startAt: string;
  endAt: string;
}

/** Parses `HH:MM:SS` from a `YYYY-MM-DDTHH:MM:SS` wall-clock string into fractional hours. */
export function hourFloatOfWallClock(wallClock: string): number {
  const timePart = wallClock.slice(11, 19);
  const [hStr, mStr, sStr] = timePart.split(':');
  const h = Number(hStr) || 0;
  const m = Number(mStr) || 0;
  const s = Number(sStr) || 0;
  return h + m / 60 + s / 3600;
}

/** Builds a `YYYY-MM-DDTHH:MM:SS` wall-clock string from a date and fractional hour. */
export function buildStartLocal(dateIso: string, startHour: number): string {
  const totalMinutes = Math.round(startHour * 60);
  const hh = String(Math.floor(totalMinutes / 60) % 24).padStart(2, '0');
  const mm = String(totalMinutes % 60).padStart(2, '0');
  return `${dateIso}T${hh}:${mm}:00`;
}

/** Formats an instant range `[startAt, endAt)` as `HH:MM–HH:MM` in `viewerTimeZone`. */
export function formatInstantRange(startAt: string, endAt: string, viewerTimeZone: string): string {
  const startWall = instantToWallClock(startAt, viewerTimeZone);
  const endWall = instantToWallClock(endAt, viewerTimeZone);
  return `${formatHour(hourFloatOfWallClock(startWall))}–${formatHour(hourFloatOfWallClock(endWall))}`;
}

/**
 * Computes the UTC query window for the active calendar view, padded by ±1 day and capped at
 * `MAX_WINDOW_DAYS` (93 days).
 */
export function buildViewWindow(
  viewMode: CalendarViewMode,
  selectedDate: string,
  fullWeekDates: readonly string[],
  monthGridCells: readonly MonthGridCell[],
  ianaTimeZone: string
): CalendarWindow {
  let firstDate = selectedDate;
  let lastDate = selectedDate;

  if (viewMode === 'week' && fullWeekDates.length > 0) {
    firstDate = fullWeekDates[0];
    lastDate = fullWeekDates[fullWeekDates.length - 1];
  } else if (viewMode === 'month' && monthGridCells.length > 0) {
    firstDate = monthGridCells[0].iso;
    lastDate = monthGridCells[monthGridCells.length - 1].iso;
  }

  const fromDate = addDays(firstDate, -1);
  // +2 days from lastDate so the half-open [fromAt, toAt) covers all of lastDate + 1 day.
  const toDate = addDays(lastDate, 2);

  const fromInstant = startOfDayInstant(fromDate, ianaTimeZone) ?? new Date(`${fromDate}T00:00:00.000Z`);
  const rawToInstant = startOfDayInstant(toDate, ianaTimeZone) ?? new Date(`${toDate}T00:00:00.000Z`);
  const maxToMs = fromInstant.getTime() + MAX_WINDOW_DAYS * DAY_MS;
  const toInstant = rawToInstant.getTime() > maxToMs ? new Date(maxToMs) : rawToInstant;

  return {
    fromAt: toWireInstant(fromInstant),
    toAt: toWireInstant(toInstant),
  };
}

function resolveLayer(raw: string): CalendarLayer {
  if (raw === 'personal' || raw === 'team' || raw === 'rooms') return raw;
  return 'personal';
}

function resolveColor(raw: string, layer: CalendarLayer): CalendarEventColor {
  if (VALID_COLORS.has(raw as CalendarEventColor)) return raw as CalendarEventColor;
  return LAYER_COLOR_MAP[layer];
}

/** The colour an event is drawn with: its own, or its layer's. */
export function eventColorOf(event: Pick<EventResponse, 'color' | 'layer'>): CalendarEventColor {
  return resolveColor(event.color, resolveLayer(event.layer));
}

/** Projects a wire `EventResponse` into the view model in `viewerTimeZone`. */
export function mapEventResponseToView(event: EventResponse, viewerTimeZone: string): CalendarViewEvent {
  const layer = resolveLayer(event.layer);
  const color = resolveColor(event.color, layer);

  if (event.isAllDay) {
    const startDate = event.startOn ?? instantToWallClock(event.startAt, viewerTimeZone).slice(0, 10);
    const endDate = event.endOn ?? startDate;
    return {
      id: event.id,
      title: event.title,
      description: event.description,
      location: event.location,
      layer,
      color,
      date: startDate,
      endDate,
      startHour: 0,
      durationHours: 24,
      isAllDay: true,
      startAt: event.startAt,
      endAt: event.endAt,
      startOn: event.startOn,
      endOn: event.endOn,
      startLocal: event.startLocal,
      timeZone: event.timeZone,
      durationMinutes: event.durationMinutes,
      organizerId: event.organizerId,
      organizerDisplayName: event.organizerDisplayName,
      roomId: event.roomId,
      teamId: event.teamId,
      attendees: event.attendees,
      kind: event.kind,
      showAs: event.showAs,
      visibility: event.visibility,
      conference: event.conference,
      agendaDocId: event.agendaDocId,
      rrule: event.rrule,
      seriesId: event.seriesId,
      recurrenceInstanceStart: event.recurrenceInstanceStart,
      reminderMinutes: event.reminderMinutes,
      cancelledAt: event.cancelledAt ?? null,
      cancelledById: event.cancelledById ?? null,
      cancelledByDisplayName: event.cancelledByDisplayName ?? null,
    };
  }

  const startWall = instantToWallClock(event.startAt, viewerTimeZone);
  const endWall = instantToWallClock(event.endAt, viewerTimeZone);
  const durationHours = Math.max(0.25, (Date.parse(event.endAt) - Date.parse(event.startAt)) / 3_600_000);

  return {
    id: event.id,
    title: event.title,
    description: event.description,
    location: event.location,
    layer,
    color,
    date: startWall.slice(0, 10),
    endDate: endWall.slice(0, 10),
    startHour: hourFloatOfWallClock(startWall),
    durationHours,
    isAllDay: false,
    startAt: event.startAt,
    endAt: event.endAt,
    startOn: event.startOn,
    endOn: event.endOn,
    startLocal: event.startLocal,
    timeZone: event.timeZone,
    durationMinutes: event.durationMinutes,
    organizerId: event.organizerId,
    organizerDisplayName: event.organizerDisplayName,
    roomId: event.roomId,
    teamId: event.teamId,
    attendees: event.attendees,
    kind: event.kind,
    showAs: event.showAs,
    visibility: event.visibility,
    conference: event.conference,
    agendaDocId: event.agendaDocId,
    rrule: event.rrule,
    seriesId: event.seriesId,
    recurrenceInstanceStart: event.recurrenceInstanceStart,
    reminderMinutes: event.reminderMinutes,
    cancelledAt: event.cancelledAt ?? null,
    cancelledById: event.cancelledById ?? null,
    cancelledByDisplayName: event.cancelledByDisplayName ?? null,
  };
}

/** True when `event` should appear on `dateIso` (inclusive `startOn..endOn` for all-day). */
export function eventOccursOnDate(event: CalendarViewEvent, dateIso: string): boolean {
  if (event.isAllDay) {
    const start = event.startOn ?? event.date;
    const end = event.endOn ?? start;
    return dateIso >= start && dateIso <= end;
  }
  return event.date === dateIso;
}

/**
 * Projects teammates' `free-busy` entries into grey busy blocks, omitting `hidden` entries and
 * deduplicating rows that match an event the caller already sees with the same start/end and owner.
 */
export function mapFreeBusyToBusyBlocks(
  entries: readonly FreeBusyUserEntryResponse[],
  existingEvents: readonly CalendarViewEvent[],
  viewerTimeZone: string
): CalendarBusyBlock[] {
  const blocks: CalendarBusyBlock[] = [];

  for (const entry of entries) {
    if (entry.visibility === 'hidden') continue;

    for (const row of entry.busy) {
      const rowStartMs = Date.parse(row.startAt);
      const rowEndMs = Date.parse(row.endAt);

      // A cancelled copy does not count as visible: the teammate is still busy at that slot.
      const alreadyVisible = existingEvents.some(
        (ev) =>
          ev.cancelledAt === null &&
          Date.parse(ev.startAt) === rowStartMs &&
          Date.parse(ev.endAt) === rowEndMs &&
          (ev.organizerId === row.ownerId || ev.attendees.some((a) => a.userId === row.ownerId))
      );
      if (alreadyVisible) continue;

      const startWall = instantToWallClock(row.startAt, viewerTimeZone);
      const durationHours = Math.max(0.25, (rowEndMs - rowStartMs) / 3_600_000);

      blocks.push({
        id: `busy-${row.ownerId}-${row.startAt}-${row.endAt}`,
        ownerId: row.ownerId,
        ownerDisplayName: row.ownerDisplayName,
        showAs: row.showAs,
        date: startWall.slice(0, 10),
        startHour: hourFloatOfWallClock(startWall),
        durationHours,
        startAt: row.startAt,
        endAt: row.endAt,
      });
    }
  }

  return blocks;
}

/** Projects `RoomTimelineEntryResponse` rows into `viewerTimeZone`. */
export function mapRoomTimelineToBookings(
  entries: readonly RoomTimelineEntryResponse[],
  viewerTimeZone: string
): CalendarRoomBooking[] {
  return entries.map((entry, idx) => {
    const startWall = instantToWallClock(entry.startAt, viewerTimeZone);
    const durationHours = Math.max(
      0.25,
      (Date.parse(entry.endAt) - Date.parse(entry.startAt)) / 3_600_000
    );
    return {
      id: entry.eventId ?? `room-booking-${entry.roomId}-${entry.startAt}-${idx}`,
      roomId: entry.roomId,
      eventId: entry.eventId,
      title: entry.title,
      bookedById: entry.bookedById,
      bookedByDisplayName: entry.bookedByDisplayName,
      date: startWall.slice(0, 10),
      startHour: hourFloatOfWallClock(startWall),
      durationHours,
      startAt: entry.startAt,
      endAt: entry.endAt,
    };
  });
}
