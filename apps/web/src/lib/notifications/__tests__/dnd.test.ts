import { describe, expect, it } from 'bun:test';
import { buildDndUpdate, formatDndTriggerLabel } from '../dnd';

describe('buildDndUpdate', () => {
  it('builds off and indefinite payloads', () => {
    const now = new Date(2026, 11, 4, 13, 30, 0);

    expect(buildDndUpdate('off', now)).toEqual({
      isDndEnabled: false,
      dndEndsAt: null,
    });

    expect(buildDndUpdate('indefinite', now)).toEqual({
      isDndEnabled: true,
      dndEndsAt: null,
    });
  });

  it('adds 60 minutes for "For 1 hour"', () => {
    const now = new Date(2026, 11, 4, 13, 30, 0);
    const expected = new Date(2026, 11, 4, 14, 30, 0).toISOString();

    expect(buildDndUpdate('1h', now)).toEqual({
      isDndEnabled: true,
      dndEndsAt: expected,
    });
  });

  it('sets tomorrow 09:00 local time for "Until tomorrow, 9:00"', () => {
    const now = new Date(2026, 11, 4, 22, 15, 0);
    const expected = new Date(2026, 11, 5, 9, 0, 0, 0).toISOString();

    expect(buildDndUpdate('tomorrow_9am', now)).toEqual({
      isDndEnabled: true,
      dndEndsAt: expected,
    });
  });

  it('rolls over month and year cleanly for "Until tomorrow, 9:00"', () => {
    const newYearsEve = new Date(2026, 11, 31, 18, 0, 0);
    const expected = new Date(2027, 0, 1, 9, 0, 0, 0).toISOString();

    expect(buildDndUpdate('tomorrow_9am', newYearsEve)).toEqual({
      isDndEnabled: true,
      dndEndsAt: expected,
    });
  });
});

describe('formatDndTriggerLabel', () => {
  const now = new Date(2026, 11, 7, 13, 30, 0); // Mon, 7 Dec 2026

  it('formats inactive, indefinite, same-day, and future-day states', () => {
    expect(formatDndTriggerLabel(null, now)).toBe('Do not disturb: off');
    expect(
      formatDndTriggerLabel({ isDndEnabled: true, dndEndsAt: null, isDndActive: false }, now)
    ).toBe('Do not disturb: off');

    expect(
      formatDndTriggerLabel({ isDndEnabled: true, dndEndsAt: null, isDndActive: true }, now)
    ).toBe('On');

    const laterToday = new Date(2026, 11, 7, 14, 30, 0).toISOString();
    expect(
      formatDndTriggerLabel(
        { isDndEnabled: true, dndEndsAt: laterToday, isDndActive: true },
        now
      )
    ).toBe('Until 14:30');

    const tomorrowMorning = new Date(2026, 11, 8, 9, 0, 0).toISOString(); // Tue 09:00
    expect(
      formatDndTriggerLabel(
        { isDndEnabled: true, dndEndsAt: tomorrowMorning, isDndActive: true },
        now
      )
    ).toBe('Until Tue 09:00');
  });
});
