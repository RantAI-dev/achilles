import type { RoomResponse } from '../../api/clients/calendar';
import { wallClockToInstant } from '../../lib/zonedTime';
import { buildStartLocal } from './calendarMappers';
import { overlaps as rangesOverlap } from './quickCreateSlots';

const SLOT_MINUTES = 60;

/** A half-open instant range `[startAt, endAt)` that blocks a slot, in wire format. */
export interface SmartBusyInterval {
  startAt: string;
  endAt: string;
}

/** One room booking row for one room, in wire format. */
export interface SmartRoomTimelineEntry {
  roomId: string;
  startAt: string;
  endAt: string;
}

export interface SmartSlotChoice {
  date: string;
  startHour: number;
  room?: RoomResponse;
}

interface SmartSlotArgs {
  orderedCandidates: readonly string[];
  preferredHours: readonly number[];
  workStartHour: number;
  workEndHour: number;
  ianaTimeZone: string;
  callerBusy: readonly SmartBusyInterval[];
  attendeeBusy: readonly SmartBusyInterval[];
  roomTimeline: readonly SmartRoomTimelineEntry[];
  rooms: readonly RoomResponse[];
}

function slotRangeMs(dateIso: string, startHour: number, ianaTimeZone: string): [number, number] | null {
  const start = wallClockToInstant(buildStartLocal(dateIso, startHour), ianaTimeZone);
  if (!start) return null;
  return [start.getTime(), start.getTime() + SLOT_MINUTES * 60_000];
}

function overlaps(startMs: number, endMs: number, startAt: string, endAt: string): boolean {
  return rangesOverlap(startMs, endMs, Date.parse(startAt), Date.parse(endAt));
}

/**
 * Picks the Smart Schedule slot: a slot is busy when the caller or any chosen
 * attendee is busy, and a room is free only when the room timeline has no entry
 * for that room overlapping the slot. First pass requires a free room whenever
 * the org has rooms; second pass (only if the first found nothing) takes the
 * first slot where everyone is free, with no room.
 */
export function pickSmartSlot(args: SmartSlotArgs): SmartSlotChoice | null {
  const isBusy = (startMs: number, endMs: number) =>
    args.callerBusy.some((b) => overlaps(startMs, endMs, b.startAt, b.endAt)) ||
    args.attendeeBusy.some((b) => overlaps(startMs, endMs, b.startAt, b.endAt));

  const freeRoomFor = (startMs: number, endMs: number): RoomResponse | undefined =>
    args.rooms.find(
      (r) => !args.roomTimeline.some((t) => t.roomId === r.id && overlaps(startMs, endMs, t.startAt, t.endAt))
    );

  const scan = (requireRoom: boolean): SmartSlotChoice | null => {
    for (const dateIso of args.orderedCandidates) {
      for (const h of args.preferredHours) {
        // An hour that begins before the working day starts (08:00 for an 08:30 start) is never proposed.
        if (h < args.workStartHour || h + 1 > args.workEndHour) continue;
        const range = slotRangeMs(dateIso, h, args.ianaTimeZone);
        if (!range) continue;
        const [startMs, endMs] = range;
        if (isBusy(startMs, endMs)) continue;
        const freeRoom = freeRoomFor(startMs, endMs);
        if (requireRoom && args.rooms.length > 0 && !freeRoom) continue;
        return { date: dateIso, startHour: h, room: freeRoom };
      }
    }
    return null;
  };

  return scan(true) ?? scan(false);
}
