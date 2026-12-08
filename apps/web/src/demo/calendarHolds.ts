// Room holds, one per occurrence of a timed event, derived from the stored records (docs/calendar-meetings.md
// "Calendar"). Deriving them keeps a series, its exceptions and a cancellation in step without a second copy.
import type { CalendarEventRecord } from './calendarStore';
import { intervalsOverlap } from './calendarTime';
import { hasRule, isExceptionRecord, rowsOf, type SeriesRow } from './calendarSeriesRows';

export interface RoomHold {
  /** The booking's id, unique per occurrence. It never contains the event id (timeline cursors carry it). */
  holdId: string;
  /** The record the hold reads from. A series occurrence holds under the master's id. */
  recordId: string;
  /** The series the hold belongs to: the master's id for a series, or the single event's own id. */
  familyId: string;
  /** The occurrence key that an edit addresses. Null for a single event. */
  key: string | null;
  orgId: string;
  roomId: string;
  bookedById: string;
  startAt: string;
  endAt: string;
  startAtMs: number;
  endAtMs: number;
}

/** 32 bits of a string's hash, as 8 hex digits (FNV-1a with a seed). */
function hash32(text: string, seed: number): string {
  let h = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * A UUID per occurrence, ordered like the server's bookings: the slot's time-ordered id first, then a
 * hash of the record and key, so the id never shows which event holds the room.
 */
function bookingIdOf(slotSeq: string, recordId: string, key: string | null): string {
  if (key === null) return slotSeq;
  const prefix = slotSeq.replace(/-/g, '').slice(0, 16);
  const tail = hash32(`${recordId}|${key}`, 1) + hash32(`${recordId}|${key}`, 2);
  const hex = prefix + tail;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function holdOf(row: SeriesRow): RoomHold | null {
  const ev = row.event;
  if (ev.roomId === null || ev.isAllDay) return null;
  return {
    holdId: bookingIdOf(ev.slotSeq, ev.id, row.key),
    recordId: ev.id,
    familyId: isExceptionRecord(ev) && !hasRule(ev) ? ev.seriesId! : ev.id,
    key: row.key,
    orgId: ev.orgId,
    roomId: ev.roomId,
    bookedById: ev.organizerId,
    startAt: row.startAt,
    endAt: row.endAt,
    startAtMs: row.startAtMs,
    endAtMs: row.endAtMs,
  };
}

/** Every hold in an org, or only the ones in `roomId`, sorted by start then hold id. */
export function roomHolds(events: Iterable<CalendarEventRecord>, orgId: string, roomId: string | null): RoomHold[] {
  const list = [...events];
  const holds: RoomHold[] = [];
  for (const ev of list) {
    if (ev.orgId !== orgId || ev.roomId === null || ev.cancelledAt !== null) continue;
    if (roomId !== null && ev.roomId !== roomId) continue;
    for (const row of rowsOf(ev, list, 'UTC', null)) {
      const hold = holdOf(row);
      if (hold) holds.push(hold);
    }
  }
  holds.sort((a, b) => (a.startAtMs !== b.startAtMs ? a.startAtMs - b.startAtMs : a.holdId < b.holdId ? -1 : a.holdId > b.holdId ? 1 : 0));
  return holds;
}

/** The holds in `roomId` that overlap `[startAtMs, endAtMs)`, except the ones `ignore` names. */
export function findHoldConflicts(
  events: Iterable<CalendarEventRecord>,
  orgId: string,
  roomId: string,
  startAtMs: number,
  endAtMs: number,
  ignore: (hold: RoomHold) => boolean = () => false,
): RoomHold[] {
  return roomHolds(events, orgId, roomId).filter(
    (h) => !ignore(h) && intervalsOverlap(h.startAtMs, h.endAtMs, startAtMs, endAtMs),
  );
}
