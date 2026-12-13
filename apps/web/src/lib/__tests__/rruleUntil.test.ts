import { describe, expect, it } from 'bun:test';
import { expandRule, parseRule, type SeriesStart } from '../rrule';
import { adjustRuleUntil, lastDayOfUntil, seriesStartAtOccurrence, untilForDate } from '../rrule/until';

const timed = (local: string, timeZone: string, durationMinutes = 60): SeriesStart => ({
  kind: 'timed',
  startLocal: local,
  timeZone,
  durationMinutes,
});

const allDay = (startOn: string, endOn = startOn): SeriesStart => ({
  kind: 'allDay',
  startOn,
  endOn,
});

function expandKeys(rawRule: string, start: SeriesStart): string[] {
  const parsed = parseRule(rawRule, start, false, 'stored');
  if (!parsed.ok) throw new Error(`expected valid rule, got ${parsed.code} for ${rawRule}`);
  return expandRule(parsed.rule, start).map((o) => ('startAt' in o ? o.startAt : o.startOn));
}

const WEEKLY_A = 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T030000Z';

describe('adjustRuleUntil', () => {
  it('row a: later time keeps the last Monday', () => {
    const oldStart = timed('2027-01-04T10:00:00', 'Asia/Jakarta');
    const newStart = timed('2027-01-04T15:00:00', 'Asia/Jakarta');
    const adjusted = adjustRuleUntil(WEEKLY_A, oldStart, newStart);
    expect(adjusted).toBe('FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T080000Z');
    const got = expandKeys(adjusted!, newStart);
    expect(got).toHaveLength(4);
    expect(got[3]).toBe('2027-01-25T08:00:00.000Z');
  });

  it('row b: earlier time keeps the last Monday', () => {
    const oldStart = timed('2027-01-04T10:00:00', 'Asia/Jakarta');
    const newStart = timed('2027-01-04T08:00:00', 'Asia/Jakarta');
    const adjusted = adjustRuleUntil(WEEKLY_A, oldStart, newStart);
    expect(adjusted).toBe('FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T010000Z');
    expect(expandKeys(adjusted!, newStart)).toHaveLength(4);
  });

  it('row c: following from 11 Jan at 15:00 keeps the last Monday', () => {
    const oldStart = timed('2027-01-11T10:00:00', 'Asia/Jakarta');
    const newStart = timed('2027-01-11T15:00:00', 'Asia/Jakarta');
    const adjusted = adjustRuleUntil(WEEKLY_A, oldStart, newStart);
    expect(adjusted).toBe('FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T080000Z');
    expect(expandKeys(adjusted!, newStart)).toHaveLength(3);
  });

  it('row d: timed to all-day keeps the last Monday as a date', () => {
    const oldStart = timed('2027-01-04T10:00:00', 'Asia/Jakarta');
    const newStart = allDay('2027-01-04');
    const adjusted = adjustRuleUntil(WEEKLY_A, oldStart, newStart);
    expect(adjusted).toBe('FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125');
    expect(expandKeys(adjusted!, newStart)).toHaveLength(4);
  });

  it('row e: all-day to timed keeps the last Monday', () => {
    const oldStart = allDay('2027-01-04');
    const newStart = timed('2027-01-04T10:00:00', 'Asia/Jakarta');
    const adjusted = adjustRuleUntil('FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125', oldStart, newStart);
    expect(adjusted).toBe('FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T030000Z');
    expect(expandKeys(adjusted!, newStart)).toHaveLength(4);
  });

  it('row f: UNTIL before the old time of day means the day before is the last day', () => {
    const oldStart = timed('2027-01-04T12:00:00', 'Asia/Jakarta');
    const newStart = timed('2027-01-04T09:00:00', 'Asia/Jakarta');
    const adjusted = adjustRuleUntil('FREQ=DAILY;UNTIL=20270125T030000Z', oldStart, newStart);
    expect(adjusted).toBe('FREQ=DAILY;UNTIL=20270124T020000Z');
    const got = expandKeys(adjusted!, newStart);
    expect(got).toHaveLength(21);
    expect(got[got.length - 1]).toBe('2027-01-24T02:00:00.000Z');
  });

  it('row g: New York later time keeps the last Monday', () => {
    const oldStart = timed('2027-01-04T21:00:00', 'America/New_York');
    const newStart = timed('2027-01-04T22:00:00', 'America/New_York');
    const adjusted = adjustRuleUntil('FREQ=WEEKLY;BYDAY=MO;UNTIL=20270126T020000Z', oldStart, newStart);
    expect(adjusted).toBe('FREQ=WEEKLY;BYDAY=MO;UNTIL=20270126T030000Z');
    expect(expandKeys(adjusted!, newStart)).toHaveLength(4);
  });

  it('row h: title only keeps UNTIL byte for byte', () => {
    const oldStart = timed('2027-01-04T10:00:00', 'Asia/Jakarta');
    expect(adjustRuleUntil(WEEKLY_A, oldStart, oldStart)).toBe(WEEKLY_A);
    expect(expandKeys(WEEKLY_A, oldStart)).toHaveLength(4);
  });

  it('row i: same zone and time after a date move keeps UNTIL byte for byte', () => {
    const oldStart = timed('2027-01-04T10:00:00', 'Asia/Jakarta');
    const newStart = timed('2027-01-05T10:00:00', 'Asia/Jakarta');
    const stored = 'FREQ=DAILY;UNTIL=20270125T030000Z';
    const adjusted = adjustRuleUntil(stored, oldStart, newStart);
    expect(adjusted).toBe(stored);
    expect(expandKeys(adjusted!, newStart)).toHaveLength(21);
  });

  it('row j: same instant in another zone keeps UNTIL byte for byte', () => {
    const oldStart = timed('2027-01-04T21:00:00', 'America/New_York');
    const newStart = timed('2027-01-05T09:00:00', 'Asia/Jakarta');
    const stored = 'FREQ=DAILY;UNTIL=20270126T020000Z';
    const adjusted = adjustRuleUntil(stored, oldStart, newStart);
    expect(adjusted).toBe(stored);
    expect(expandKeys(adjusted!, newStart)).toHaveLength(22);
  });

  it('row k: following from the last Monday keeps that Monday', () => {
    const oldStart = timed('2027-01-25T10:00:00', 'Asia/Jakarta');
    const newStart = timed('2027-01-25T15:00:00', 'Asia/Jakarta');
    const adjusted = adjustRuleUntil(WEEKLY_A, oldStart, newStart);
    expect(adjusted).toBe('FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T080000Z');
    const got = expandKeys(adjusted!, newStart);
    expect(got).toEqual(['2027-01-25T08:00:00.000Z']);
  });

  it('row l: following to all-day keeps the last Monday as a date', () => {
    const oldStart = timed('2027-01-11T10:00:00', 'Asia/Jakarta');
    const newStart = allDay('2027-01-11');
    const adjusted = adjustRuleUntil(WEEKLY_A, oldStart, newStart);
    expect(adjusted).toBe('FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125');
    expect(expandKeys(adjusted!, newStart)).toHaveLength(3);
  });

  it('a last day whose new time is skipped by daylight saving keeps its occurrence', () => {
    // 2027-03-14 is the US spring-forward day: 02:30 does not exist in New York and resolves forward to 03:30 EDT.
    const oldStart = timed('2027-03-07T10:00:00', 'America/New_York');
    const newStart = timed('2027-03-07T02:30:00', 'America/New_York');
    const adjusted = adjustRuleUntil('FREQ=WEEKLY;BYDAY=SU;UNTIL=20270314T140000Z', oldStart, newStart);
    expect(adjusted).toBe('FREQ=WEEKLY;BYDAY=SU;UNTIL=20270314T073000Z');
    const got = expandKeys(adjusted!, newStart);
    expect(got).toEqual(['2027-03-07T07:30:00.000Z', '2027-03-14T07:30:00.000Z']);
    expect(untilForDate({ year: 2027, month: 3, day: 14 }, newStart)).toBe('20270314T073000Z');
  });

  it('a last day at a repeated wall time resolves to the earlier instant as expandRule does', () => {
    const oldStart = timed('2027-10-31T10:00:00', 'America/New_York');
    const newStart = timed('2027-10-31T01:30:00', 'America/New_York');
    const adjusted = adjustRuleUntil('FREQ=WEEKLY;BYDAY=SU;UNTIL=20271107T150000Z', oldStart, newStart);
    // 2027-11-07T01:30 EDT is 05:30Z (earlier than 06:30Z EST).
    expect(adjusted).toBe('FREQ=WEEKLY;BYDAY=SU;UNTIL=20271107T053000Z');
    expect(expandKeys(adjusted!, newStart)).toEqual(['2027-10-31T05:30:00.000Z', '2027-11-07T05:30:00.000Z']);
  });

  it('rules without UNTIL and all-day date moves keep the rule byte for byte', () => {
    const oldStart = timed('2027-01-04T10:00:00', 'Asia/Jakarta');
    const newStart = timed('2027-01-04T15:00:00', 'Asia/Jakarta');
    expect(adjustRuleUntil('FREQ=WEEKLY;BYDAY=MO;COUNT=4', oldStart, newStart)).toBe('FREQ=WEEKLY;BYDAY=MO;COUNT=4');
    expect(adjustRuleUntil('FREQ=WEEKLY;BYDAY=MO', oldStart, newStart)).toBe('FREQ=WEEKLY;BYDAY=MO');
    const adOld = allDay('2027-01-04');
    const adNew = allDay('2027-01-05');
    expect(adjustRuleUntil('FREQ=DAILY;UNTIL=20270125', adOld, adNew)).toBe('FREQ=DAILY;UNTIL=20270125');
  });

  it('a new start after the last day produces an UNTIL rejected by parseRule as out_of_range', () => {
    const oldStart = timed('2027-01-04T10:00:00', 'Asia/Jakarta');
    const newStart = timed('2027-01-26T15:00:00', 'Asia/Jakarta');
    const adjusted = adjustRuleUntil(WEEKLY_A, oldStart, newStart);
    expect(adjusted).toBe('FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T080000Z');
    expect(parseRule(adjusted!, newStart, false)).toEqual({ ok: false, code: 'out_of_range' });
  });

  it('row n: same instant in same zone across DST gap is a time change', () => {
    const oldStart = timed('2027-03-14T02:30:00', 'America/New_York');
    const newStart = timed('2027-03-14T03:30:00', 'America/New_York');
    const adjusted = adjustRuleUntil('FREQ=WEEKLY;BYDAY=SU;UNTIL=20270321T063000Z', oldStart, newStart);
    expect(adjusted).toBe('FREQ=WEEKLY;BYDAY=SU;UNTIL=20270321T073000Z');
    expect(expandKeys(adjusted!, newStart)).toEqual(['2027-03-14T07:30:00.000Z', '2027-03-21T07:30:00.000Z']);
  });

  it('row o: same instant in another zone keeps the last Monday across DST', () => {
    const oldStart = timed('2027-03-01T09:00:00', 'America/New_York');
    const newStart = timed('2027-03-01T14:00:00', 'UTC');
    const adjusted = adjustRuleUntil('FREQ=WEEKLY;BYDAY=MO;UNTIL=20270329T130000Z', oldStart, newStart);
    expect(adjusted).toBe('FREQ=WEEKLY;BYDAY=MO;UNTIL=20270329T140000Z');
    const got = expandKeys(adjusted!, newStart);
    expect(got).toHaveLength(5);
    expect(got[4]).toBe('2027-03-29T14:00:00.000Z');
  });

  it('row p: same instant in another zone shifts the last day with the start date', () => {
    const oldStart = timed('2027-03-01T19:30:00', 'America/New_York');
    const newStart = timed('2027-03-02T00:30:00', 'UTC');
    const adjusted = adjustRuleUntil('FREQ=DAILY;UNTIL=20270329T233000Z', oldStart, newStart);
    expect(adjusted).toBe('FREQ=DAILY;UNTIL=20270330T003000Z');
    const got = expandKeys(adjusted!, newStart);
    expect(got).toHaveLength(29);
    expect(got[28]).toBe('2027-03-30T00:30:00.000Z');
  });
});

describe('lastDayOfUntil and seriesStartAtOccurrence', () => {
  it('lastDayOfUntil returns null on mismatched kind', () => {
    expect(lastDayOfUntil('20270125', timed('2027-01-04T10:00:00', 'Asia/Jakarta'))).toBeNull();
    expect(lastDayOfUntil('20270125T030000Z', allDay('2027-01-04'))).toBeNull();
  });

  it('seriesStartAtOccurrence keeps the master time of day even on a DST gap day', () => {
    const masterStart = timed('2027-03-07T02:30:00', 'America/New_York');
    const occKeyMs = Date.parse('2027-03-14T07:30:00.000Z');
    expect(seriesStartAtOccurrence(masterStart, occKeyMs)).toEqual(timed('2027-03-14T02:30:00', 'America/New_York'));
  });

  it('seriesStartAtOccurrence preserves multi-day all-day span', () => {
    expect(seriesStartAtOccurrence(allDay('2027-01-04', '2027-01-06'), Date.parse('2027-01-11T00:00:00.000Z'))).toEqual(
      allDay('2027-01-11', '2027-01-13'),
    );
  });
});
