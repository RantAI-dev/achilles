import { describe, expect, it } from 'bun:test';
import { canonicalRule, expandRule, parseRule, type SeriesStart } from '../rrule';

describe('canonicalRule sorting', () => {
  it('sorts MONTHLY BYDAY by weekday then positive ordinals ascending then negative ascending', () => {
    const start: SeriesStart = {
      kind: 'timed',
      startLocal: '2026-01-05T09:00:00',
      timeZone: 'UTC',
      durationMinutes: 30,
    };
    const parsed = parseRule('FREQ=MONTHLY;BYDAY=-1FR,3MO,1FR,-2MO,1MO;COUNT=3', start, false);
    if (!parsed.ok) throw new Error(parsed.code);
    expect(canonicalRule(parsed.rule)).toBe('FREQ=MONTHLY;BYDAY=1MO,3MO,-2MO,1FR,-1FR;COUNT=3');
  });

  it('sorts MONTHLY BYMONTHDAY ascending with -1 last', () => {
    const start: SeriesStart = {
      kind: 'allDay',
      startOn: '2026-01-01',
      endOn: '2026-01-01',
    };
    const parsed = parseRule('FREQ=MONTHLY;BYMONTHDAY=-1,15,1,10;COUNT=4', start, false);
    if (!parsed.ok) throw new Error(parsed.code);
    expect(canonicalRule(parsed.rule)).toBe('FREQ=MONTHLY;BYMONTHDAY=1,10,15,-1;COUNT=4');
  });
});

describe('parseRule edge cases', () => {
  const timedStart: SeriesStart = {
    kind: 'timed',
    startLocal: '2026-01-01T09:00:00',
    timeZone: 'UTC',
    durationMinutes: 30,
  };

  it('rejects rules longer than 500 characters as invalid_format', () => {
    const padding = Array.from({ length: 160 }, (_, i) => `${i + 1}`).join(',');
    const raw = `FREQ=MONTHLY;BYMONTHDAY=${padding}`;
    expect(raw.length).toBeGreaterThan(500);
    expect(parseRule(raw, timedStart, false)).toEqual({ ok: false, code: 'invalid_format' });
  });

  it('allows COUNT > 500 in stored mode without a room', () => {
    const parsed = parseRule('FREQ=DAILY;COUNT=501', timedStart, false, 'stored');
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(expandRule(parsed.rule, timedStart)).toHaveLength(501);
    }
  });

  it('rejects invalid timeZone, roll-over startLocal, and roll-over startOn as invalid_format', () => {
    expect(
      parseRule('FREQ=DAILY;COUNT=2', { ...timedStart, timeZone: 'Mars/Olympus' }, false),
    ).toEqual({ ok: false, code: 'invalid_format' });

    expect(
      parseRule('FREQ=DAILY;COUNT=2', { ...timedStart, startLocal: '2026-02-30T09:00:00' }, false),
    ).toEqual({ ok: false, code: 'invalid_format' });

    expect(
      parseRule('FREQ=DAILY;COUNT=2', { kind: 'allDay', startOn: '2026-02-29', endOn: '2026-02-29' }, false),
    ).toEqual({ ok: false, code: 'invalid_format' });
  });

  it('rejects -0 in BYDAY and BYMONTHDAY as invalid_format', () => {
    expect(parseRule('FREQ=MONTHLY;BYDAY=-0MO', timedStart, false)).toEqual({
      ok: false,
      code: 'invalid_format',
    });
    expect(parseRule('FREQ=MONTHLY;BYMONTHDAY=-0', timedStart, false)).toEqual({
      ok: false,
      code: 'invalid_format',
    });
  });
});

describe('expandRule far windows, boundaries, and midnight DST', () => {
  it('skips periods for unbounded WEEKLY, MONTHLY, and YEARLY rules in far windows', () => {
    const start: SeriesStart = {
      kind: 'timed',
      startLocal: '2000-01-03T23:30:00',
      timeZone: 'UTC',
      durationMinutes: 120,
    };

    const weekly = parseRule('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE', start, false);
    if (!weekly.ok) throw new Error(weekly.code);
    // 2099-01-07 is a Wednesday; 2099-01-05 is Monday. Check window catches both and an overlap.
    const wOccs = expandRule(weekly.rule, start, {
      fromAt: '2099-01-06T00:30:00.000Z',
      toAt: '2099-01-10T00:00:00.000Z',
    });
    expect(wOccs).toEqual([
      { startAt: '2099-01-05T23:30:00.000Z', endAt: '2099-01-06T01:30:00.000Z' },
      { startAt: '2099-01-07T23:30:00.000Z', endAt: '2099-01-08T01:30:00.000Z' },
    ]);

    const monthly = parseRule('FREQ=MONTHLY;BYDAY=1MO', start, false);
    if (!monthly.ok) throw new Error(monthly.code);
    const mOccs = expandRule(monthly.rule, start, {
      fromAt: '2099-06-01T00:00:00.000Z',
      toAt: '2099-08-01T00:00:00.000Z',
    });
    expect(mOccs).toEqual([
      { startAt: '2099-06-01T23:30:00.000Z', endAt: '2099-06-02T01:30:00.000Z' },
      { startAt: '2099-07-06T23:30:00.000Z', endAt: '2099-07-07T01:30:00.000Z' },
    ]);

    const yearly = parseRule('FREQ=YEARLY;INTERVAL=3', start, false);
    if (!yearly.ok) throw new Error(yearly.code);
    const yOccs = expandRule(yearly.rule, start, {
      fromAt: '2099-01-01T00:00:00.000Z',
      toAt: '2100-01-01T00:00:00.000Z',
    });
    expect(yOccs).toEqual([
      { startAt: '2099-01-03T23:30:00.000Z', endAt: '2099-01-04T01:30:00.000Z' },
    ]);
  });

  it('keeps multi-day all-day occurrences that start before fromOn when skipping periods', () => {
    const start: SeriesStart = {
      kind: 'allDay',
      startOn: '2000-01-01',
      endOn: '2000-01-04',
    };
    const parsed = parseRule('FREQ=MONTHLY', start, false);
    if (!parsed.ok) throw new Error(parsed.code);
    const occs = expandRule(parsed.rule, start, {
      fromOn: '2099-05-03',
      toOn: '2099-05-10',
    });
    expect(occs).toEqual([{ startOn: '2099-05-01', endOn: '2099-05-04' }]);
  });

  it('returns empty for mismatched or inverted windows and stops timed series at 2099-12-31', () => {
    const timed: SeriesStart = {
      kind: 'timed',
      startLocal: '2099-12-30T10:00:00',
      timeZone: 'UTC',
      durationMinutes: 60,
    };
    const parsed = parseRule('FREQ=DAILY', timed, false);
    if (!parsed.ok) throw new Error(parsed.code);

    expect(expandRule(parsed.rule, timed, { fromOn: '2099-12-30', toOn: '2099-12-31' })).toEqual([]);
    expect(
      expandRule(parsed.rule, timed, {
        fromAt: '2099-12-31T00:00:00.000Z',
        toAt: '2099-12-31T00:00:00.000Z',
      }),
    ).toEqual([]);
    expect(
      expandRule(parsed.rule, timed, {
        fromAt: '2099-12-30T00:00:00.000Z',
        toAt: '2100-01-05T00:00:00.000Z',
      }),
    ).toEqual([
      { startAt: '2099-12-30T10:00:00.000Z', endAt: '2099-12-30T11:00:00.000Z' },
      { startAt: '2099-12-31T10:00:00.000Z', endAt: '2099-12-31T11:00:00.000Z' },
    ]);
  });

  it('resolves midnight wall clocks across DST transitions (hour 24 handling)', () => {
    // America/Havana springs forward from 00:00 to 01:00 on 2026-03-08 (UTC-5 -> UTC-4).
    const start: SeriesStart = {
      kind: 'timed',
      startLocal: '2026-03-07T00:00:00',
      timeZone: 'America/Havana',
      durationMinutes: 60,
    };
    const parsed = parseRule('FREQ=DAILY;COUNT=3', start, false);
    if (!parsed.ok) throw new Error(parsed.code);
    expect(expandRule(parsed.rule, start)).toEqual([
      { startAt: '2026-03-07T05:00:00.000Z', endAt: '2026-03-07T06:00:00.000Z' },
      { startAt: '2026-03-08T05:00:00.000Z', endAt: '2026-03-08T06:00:00.000Z' },
      { startAt: '2026-03-09T04:00:00.000Z', endAt: '2026-03-09T05:00:00.000Z' },
    ]);
  });
});
