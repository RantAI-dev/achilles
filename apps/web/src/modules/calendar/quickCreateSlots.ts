import type { FreeBusyUserEntryResponse, RoomResponse } from '../../api/clients/calendar';
import type { CalendarRoomBooking } from './calendarMappers';

const STEP_MS = 15 * 60_000;

/** Half-open ranges in ms overlap when each starts before the other ends. */
export const overlaps = (aStart: number, aEnd: number, bStart: number, bEnd: number) => aStart < bEnd && bStart < aEnd;

interface GuestClash {
  userId: string;
  startAt: string;
  endAt: string;
}

/** The busy time of each guest that falls in the slot, first by start. Hidden calendars say nothing. */
export function guestClashes(entries: readonly FreeBusyUserEntryResponse[], fromMs: number, toMs: number): GuestClash[] {
  const clashes: GuestClash[] = [];
  for (const entry of entries) {
    if (entry.visibility === 'hidden') continue;
    const hit = entry.busy.find((b) => overlaps(Date.parse(b.startAt), Date.parse(b.endAt), fromMs, toMs));
    if (hit) clashes.push({ userId: entry.userId, startAt: hit.startAt, endAt: hit.endAt });
  }
  return clashes.sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
}

/**
 * The first start, at or after `fromMs` on a 15-minute step, where a slot of `durationMs` touches
 * nobody's busy time and still ends by `limitMs`; null when the day has no such time left.
 */
export function nextFreeStart(
  entries: readonly FreeBusyUserEntryResponse[],
  fromMs: number,
  durationMs: number,
  limitMs: number,
): number | null {
  const busy = entries
    .filter((e) => e.visibility !== 'hidden')
    .flatMap((e) => e.busy.map((b) => [Date.parse(b.startAt), Date.parse(b.endAt)] as const));
  let start = fromMs;
  while (start + durationMs <= limitMs) {
    const blocking = busy.filter(([s, e]) => overlaps(s, e, start, start + durationMs));
    if (blocking.length === 0) return start;
    const latestEnd = Math.max(...blocking.map(([, e]) => e));
    start = Math.ceil(latestEnd / STEP_MS) * STEP_MS;
  }
  return null;
}

/** Rooms with no booking in the slot, by the bookings the calendar already loaded. */
export function freeRooms(
  rooms: readonly RoomResponse[],
  bookings: readonly CalendarRoomBooking[],
  fromMs: number,
  toMs: number,
): RoomResponse[] {
  const taken = new Set(
    bookings.filter((b) => overlaps(Date.parse(b.startAt), Date.parse(b.endAt), fromMs, toMs)).map((b) => b.roomId),
  );
  return rooms.filter((r) => r.archivedAt === null && !taken.has(r.id));
}
