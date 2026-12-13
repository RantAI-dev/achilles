import { describe, expect, it } from 'bun:test';
import {
  GRID_HOURS,
  HOUR_HEIGHT,
  layoutSegments,
  segmentBox,
  segmentOnDate,
  segmentStartLabel,
  stackSegments,
  uniqueKeys,
} from '../calendarSegments';
import { pickSmartSlot } from '../smartSchedule';

const range = (startAt: string, endAt: string) => ({ startAt, endAt });

describe('full-day hour grid constants', () => {
  it('uses 72px hours labelled 00:00 to 23:00', () => {
    expect(HOUR_HEIGHT).toBe(72);
    expect([...GRID_HOURS]).toEqual(Array.from({ length: 24 }, (_, h) => h));
  });
});

describe('segmentOnDate', () => {
  it('draws a 20:00 event at its own hour, not clamped to working hours', () => {
    expect(segmentOnDate(range('2026-12-15T20:00:00.000Z', '2026-12-15T21:00:00.000Z'), '2026-12-15', 'UTC')).toEqual({
      startHour: 20,
      endHour: 21,
      continuesBefore: false,
      continuesAfter: false,
    });
    expect(segmentBox({ startHour: 20, endHour: 21, continuesBefore: false, continuesAfter: false })).toEqual({
      topPx: 1442,
      heightPx: 68,
    });
    expect(segmentBox({ startHour: 6, endHour: 7, continuesBefore: false, continuesAfter: false }).topPx).toBe(434);
  });

  it('uses the viewer zone wall clock: 09:00 in Jakarta is 02:00 for a UTC viewer', () => {
    const slot = range('2026-12-15T02:00:00.000Z', '2026-12-15T03:00:00.000Z');
    expect(segmentOnDate(slot, '2026-12-15', 'UTC')?.startHour).toBe(2);
    expect(segmentOnDate(slot, '2026-12-15', 'Asia/Jakarta')?.startHour).toBe(9);
  });

  it('splits an overnight event at midnight on both days', () => {
    const slot = range('2026-12-15T22:00:00.000Z', '2026-12-16T02:00:00.000Z');
    expect(segmentOnDate(slot, '2026-12-15', 'UTC')).toEqual({
      startHour: 22,
      endHour: 24,
      continuesBefore: false,
      continuesAfter: true,
    });
    expect(segmentOnDate(slot, '2026-12-16', 'UTC')).toEqual({
      startHour: 0,
      endHour: 2,
      continuesBefore: true,
      continuesAfter: false,
    });
    expect(segmentOnDate(slot, '2026-12-14', 'UTC')).toBeNull();
    expect(segmentOnDate(slot, '2026-12-17', 'UTC')).toBeNull();
  });

  it('draws a three-day event as a full middle day', () => {
    const slot = range('2026-12-15T22:00:00.000Z', '2026-12-18T02:00:00.000Z');
    expect(segmentOnDate(slot, '2026-12-16', 'UTC')).toEqual({
      startHour: 0,
      endHour: 24,
      continuesBefore: true,
      continuesAfter: true,
    });
    expect(segmentOnDate(slot, '2026-12-17', 'UTC')?.endHour).toBe(24);
    expect(segmentOnDate(slot, '2026-12-18', 'UTC')).toEqual({
      startHour: 0,
      endHour: 2,
      continuesBefore: true,
      continuesAfter: false,
    });
  });

  it('gives no segment on the day an event ends exactly at midnight', () => {
    const slot = range('2026-12-15T22:00:00.000Z', '2026-12-16T00:00:00.000Z');
    expect(segmentOnDate(slot, '2026-12-15', 'UTC')).toEqual({
      startHour: 22,
      endHour: 24,
      continuesBefore: false,
      continuesAfter: false,
    });
    expect(segmentOnDate(slot, '2026-12-16', 'UTC')).toBeNull();
  });

  it('keeps a 10-minute event at its own start (the card gets the 32px minimum height)', () => {
    const segment = segmentOnDate(range('2026-12-15T10:00:00.000Z', '2026-12-15T10:10:00.000Z'), '2026-12-15', 'UTC');
    expect(segment?.startHour).toBe(10);
    expect(segment && segmentBox(segment).heightPx).toBe(32);
  });

  it('lets a 23:50 card start at its own time and extend past the grid bottom', () => {
    const segment = segmentOnDate(range('2026-12-15T23:50:00.000Z', '2026-12-16T00:10:00.000Z'), '2026-12-15', 'UTC');
    expect(segment?.startHour).toBeCloseTo(23 + 50 / 60, 6);
    expect(segment?.endHour).toBe(24);
    const box = segment ? segmentBox(segment) : null;
    expect(box?.topPx).toBe(1718);
    expect(box && box.topPx + box.heightPx).toBe(1750);
    expect(GRID_HOURS.length * HOUR_HEIGHT).toBe(1728);
  });

  it('spans the wall-clock hours on the 23-hour spring-forward day', () => {
    // 2026-03-08 in Los Angeles: 02:00 jumps to 03:00. 01:30 PST to 03:30 PDT is one real
    // hour, but the card spans its wall-clock hours 01:30-03:30.
    const segment = segmentOnDate(
      range('2026-03-08T09:30:00.000Z', '2026-03-08T10:30:00.000Z'),
      '2026-03-08',
      'America/Los_Angeles'
    );
    expect(segment).toEqual({ startHour: 1.5, endHour: 3.5, continuesBefore: false, continuesAfter: false });
  });

  it('fills the last day of a range that ends exactly at the next midnight', () => {
    expect(segmentOnDate(range('2026-12-15T22:00:00.000Z', '2026-12-17T00:00:00.000Z'), '2026-12-16', 'UTC')).toEqual({
      startHour: 0,
      endHour: 24,
      continuesBefore: true,
      continuesAfter: false,
    });
  });

  it('fills 01:00 to 24:00 on the 23-hour spring-forward day, not 01:00 to 23:00', () => {
    // 2026-03-08 01:00 PST is 09:00Z; 2026-03-09 00:00 PDT is 07:00Z, the next midnight.
    expect(
      segmentOnDate(range('2026-03-08T09:00:00.000Z', '2026-03-09T07:00:00.000Z'), '2026-03-08', 'America/Los_Angeles')
    ).toEqual({ startHour: 1, endHour: 24, continuesBefore: false, continuesAfter: false });
  });

  it('uses start plus the real elapsed time when the fall-back wall clock goes backwards', () => {
    // 2026-11-01 in Los Angeles: 01:45 PDT (08:45Z) to 01:15 PST (09:15Z) reads backwards
    // on the wall clock (1.75 to 1.25), so the end is the start plus 30 real minutes.
    const reversed = segmentOnDate(
      range('2026-11-01T08:45:00.000Z', '2026-11-01T09:15:00.000Z'),
      '2026-11-01',
      'America/Los_Angeles'
    );
    expect(reversed?.startHour).toBeCloseTo(1.75, 6);
    expect(reversed?.endHour).toBeCloseTo(2.25, 6);
    // The repeated hour itself: 01:30 PDT to 01:30 PST has a zero wall-clock range.
    const repeated = segmentOnDate(
      range('2026-11-01T08:30:00.000Z', '2026-11-01T09:30:00.000Z'),
      '2026-11-01',
      'America/Los_Angeles'
    );
    expect(repeated).toEqual({ startHour: 1.5, endHour: 2.5, continuesBefore: false, continuesAfter: false });
  });
});

describe('layoutSegments', () => {
  const seg = (startHour: number, endHour: number) => ({ startHour, endHour, continuesBefore: false, continuesAfter: false });

  it('assigns columns per connected group through a chain, reusing a freed column', () => {
    const laid = layoutSegments([
      { id: 'a', segment: seg(9, 10) },
      { id: 'b', segment: seg(9.5, 10.5) },
      { id: 'c', segment: seg(10, 11) },
      { id: 'd', segment: seg(14, 15) },
      { id: 'e', segment: seg(14.5, 15.5) },
    ]);
    const byId = new Map(laid.map((l) => [l.id, l]));
    // A overlaps B, B overlaps C, A does not overlap C: one group of two columns.
    expect(byId.get('a')).toMatchObject({ column: 0, columns: 2 });
    expect(byId.get('b')).toMatchObject({ column: 1, columns: 2 });
    expect(byId.get('c')).toMatchObject({ column: 0, columns: 2 });
    // The unrelated pair is not narrowed by the chain elsewhere.
    expect(byId.get('d')?.columns).toBe(2);
    expect(byId.get('e')?.columns).toBe(2);
  });

  it('lets items whose drawn boxes touch share one full-width column', () => {
    // A 10-minute card is drawn 32px tall: 09:00+32px ends where a 09:26:40 card starts.
    const laid = layoutSegments([
      { id: 'a', segment: seg(9, 9 + 10 / 60) },
      { id: 'b', segment: seg(9 + 32 / 72, 10) },
    ]);
    expect(laid[0]).toMatchObject({ column: 0, columns: 1 });
    expect(laid[1]).toMatchObject({ column: 0, columns: 1 });
  });

  it('never overlaps drawn boxes: the 32px minimum can push a card into the next one', () => {
    const laid = layoutSegments([
      { id: 'a', segment: seg(10, 10 + 10 / 60) },
      { id: 'b', segment: seg(10 + 20 / 60, 11) },
    ]);
    expect(laid[0].columns).toBe(2);
    expect(laid[1].columns).toBe(2);
    expect(laid[0].column).not.toBe(laid[1].column);
  });

  it('gives two items with one id their own columns, in list order', () => {
    // Two busy blocks of one person at one time share an id; each still needs its own column.
    expect(
      layoutSegments([
        { id: 'busy-x', segment: seg(9, 10) },
        { id: 'busy-x', segment: seg(9, 10) },
      ])
    ).toEqual([
      { id: 'busy-x', column: 0, columns: 2 },
      { id: 'busy-x', column: 1, columns: 2 },
    ]);
  });
});

describe('stackSegments (rooms)', () => {
  it('stacks overlapping bookings in rows and reuses a row after a touch', () => {
    const stacked = stackSegments([
      { id: 'a', startHour: 9, endHour: 10 },
      { id: 'b', startHour: 9.5, endHour: 10.5 },
      { id: 'c', startHour: 10, endHour: 11 },
    ]);
    const byId = new Map(stacked.map((s) => [s.id, s]));
    expect(byId.get('a')?.row).toBe(0);
    expect(byId.get('b')?.row).toBe(1);
    expect(byId.get('c')?.row).toBe(0);
    expect(byId.get('b')?.rows).toBe(2);
  });

  it('stacks two bookings with one id in two rows', () => {
    const stacked = stackSegments([
      { id: 'same', startHour: 9, endHour: 10 },
      { id: 'same', startHour: 9, endHour: 10 },
    ]);
    expect(stacked.map((s) => s.row)).toEqual([0, 1]);
    expect(stacked[0].rows).toBe(2);
  });
});

describe('segmentStartLabel and uniqueKeys', () => {
  it('labels a continuation by its end, and a middle day as all day', () => {
    const slot = range('2026-12-15T22:00:00.000Z', '2026-12-18T02:00:00.000Z');
    const at = (date: string) => segmentOnDate(slot, date, 'UTC');
    expect(segmentStartLabel(at('2026-12-15')!, slot, 'UTC')).toBe('22:00');
    expect(segmentStartLabel(at('2026-12-16')!, slot, 'UTC')).toBe('all day');
    expect(segmentStartLabel(at('2026-12-18')!, slot, 'UTC')).toBe('until 02:00');
  });

  it('keeps the first of a repeated key and suffixes the rest', () => {
    expect(uniqueKeys(['day-a', 'day-b', 'day-a', 'day-a'])).toEqual(['day-a', 'day-b', 'day-a~2', 'day-a~3']);
  });
});

describe('Smart Schedule with fractional working hours', () => {
  it('never proposes an hour that begins before workStartHour', () => {
    const choice = pickSmartSlot({
      orderedCandidates: ['2026-12-15'],
      preferredHours: [8, 9, 10],
      workStartHour: 8.5,
      workEndHour: 17.5,
      ianaTimeZone: 'UTC',
      callerBusy: [],
      attendeeBusy: [],
      roomTimeline: [],
      rooms: [],
    });
    expect(choice?.startHour).toBe(9);
    expect(
      pickSmartSlot({
        orderedCandidates: ['2026-12-15'],
        preferredHours: [8],
        workStartHour: 8.5,
        workEndHour: 17.5,
        ianaTimeZone: 'UTC',
        callerBusy: [],
        attendeeBusy: [],
        roomTimeline: [],
        rooms: [],
      })
    ).toBeNull();
  });
});
