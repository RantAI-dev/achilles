import { describe, expect, it } from 'bun:test';
import type { RoomResponse } from '../../../api/clients/calendar';
import type { CalendarRoomBooking } from '../calendarMappers';
import { freeRooms, guestClashes, nextFreeStart } from '../quickCreateSlots';

const at = (hhmm: string) => Date.parse(`2026-12-15T${hhmm}:00.000Z`);
const busy = (userId: string, from: string, to: string, visibility = 'free_busy') => ({
  userId,
  visibility,
  busy: [{ startAt: `2026-12-15T${from}:00.000Z`, endAt: `2026-12-15T${to}:00.000Z`, showAs: 'busy' }],
});
const HOUR = 3_600_000;

describe('quick create slots', () => {
  it('names the guests busy in the slot and skips hidden calendars', () => {
    const entries = [busy('b', '10:30', '11:00'), busy('a', '09:30', '10:15'), busy('h', '10:00', '11:00', 'hidden')];
    expect(guestClashes(entries as never, at('10:00'), at('11:00')).map((c) => c.userId)).toEqual(['a', 'b']);
  });

  it('finds the next start where nobody is busy, on a 15-minute step', () => {
    const entries = [busy('a', '09:00', '09:20'), busy('b', '09:30', '10:00')];
    expect(nextFreeStart(entries as never, at('09:00'), HOUR / 2, at('23:59'))).toBe(at('10:00'));
    expect(nextFreeStart([busy('a', '09:00', '09:20')] as never, at('09:00'), HOUR / 4, at('23:59'))).toBe(at('09:30'));
    expect(nextFreeStart([busy('a', '09:00', '09:40')] as never, at('09:00'), HOUR / 4, at('23:59'))).toBe(at('09:45'));
    expect(nextFreeStart([busy('a', '09:00', '23:30')] as never, at('09:00'), HOUR, at('23:59'))).toBeNull();
  });

  it('lists rooms with no booking in the slot', () => {
    const rooms = [{ id: 'r1', archivedAt: null }, { id: 'r2', archivedAt: null }, { id: 'r3', archivedAt: '2026-01-01' }] as RoomResponse[];
    const bookings = [{ roomId: 'r1', startAt: '2026-12-15T09:30:00.000Z', endAt: '2026-12-15T10:30:00.000Z' }] as CalendarRoomBooking[];
    expect(freeRooms(rooms, bookings, at('10:00'), at('11:00')).map((r) => r.id)).toEqual(['r2']);
    expect(freeRooms(rooms, bookings, at('10:30'), at('11:00')).map((r) => r.id)).toEqual(['r1', 'r2']);
  });
});
