import { describe, expect, it } from 'bun:test';
import type { SeriesStart } from '../../../lib/rrule';
import { buildRepeatRule, defaultRepeatState, repeatStateFromRule, type RepeatState } from '../recurrenceRule';
import { previewRule } from '../recurrencePreview';
import { summarizeRule } from '../recurrenceSummary';

const NEW_YORK_MONDAY: SeriesStart = { kind: 'timed', startLocal: '2027-03-08T09:00:00', timeZone: 'America/New_York', durationMinutes: 30 };
const weekly = (over: Partial<RepeatState>): RepeatState => ({ ...defaultRepeatState('2027-03-08'), freq: 'weekly', ...over });

describe('buildRepeatRule', () => {
  it('builds the canonical weekly rule from the chosen weekdays and count', () => {
    const built = buildRepeatRule(weekly({ weekdays: [4, 1], end: { kind: 'count', count: 6 } }), NEW_YORK_MONDAY, false);
    expect(built).toEqual({ ok: true, rule: 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6' });
  });

  it('leaves the rule empty when the event does not repeat', () => {
    expect(buildRepeatRule(defaultRepeatState('2027-03-08'), NEW_YORK_MONDAY, false)).toEqual({ ok: true, rule: null });
  });

  it('refuses a weekly rule that leaves out the start weekday, with the readable message', () => {
    const built = buildRepeatRule(weekly({ weekdays: [2], end: { kind: 'count', count: 3 } }), NEW_YORK_MONDAY, false);
    expect(built).toEqual({ ok: false, message: 'The first occurrence must fall on one of the repeat days.' });
  });

  it('refuses a meeting room series without an end, and says why', () => {
    const built = buildRepeatRule(weekly({ end: { kind: 'never' } }), NEW_YORK_MONDAY, true);
    expect(built).toEqual({
      ok: false,
      message: 'A repeating meeting room booking needs an end: a number of occurrences or an end date.',
    });
    expect(buildRepeatRule(weekly({ end: { kind: 'never' } }), NEW_YORK_MONDAY, false).ok).toBe(true);
  });

  it('caps the count at 500 and rejects an empty weekday set', () => {
    expect(buildRepeatRule(weekly({ end: { kind: 'count', count: 501 } }), NEW_YORK_MONDAY, false).ok).toBe(false);
    expect(buildRepeatRule(weekly({ weekdays: [], end: { kind: 'count', count: 2 } }), NEW_YORK_MONDAY, false)).toEqual({
      ok: false,
      message: 'Choose at least one weekday.',
    });
  });

  it('writes a timed UNTIL as the UTC instant of the start time on the end date, in the event zone', () => {
    const built = buildRepeatRule(weekly({ weekdays: [1], end: { kind: 'until', date: '2027-03-19' } }), NEW_YORK_MONDAY, false);
    // 14 March 2027 is the DST change, so 19 March is EDT (UTC-4): 09:00 local is 13:00Z.
    expect(built).toEqual({ ok: true, rule: 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20270319T130000Z' });
  });

  it('writes an all-day UNTIL as a date', () => {
    const allDay: SeriesStart = { kind: 'allDay', startOn: '2027-03-08', endOn: '2027-03-08' };
    expect(buildRepeatRule({ ...defaultRepeatState('2027-03-08'), freq: 'daily', end: { kind: 'until', date: '2027-03-12' } }, allDay, false))
      .toEqual({ ok: true, rule: 'FREQ=DAILY;UNTIL=20270312' });
  });
});

describe('repeatStateFromRule', () => {
  it('reads a stored rule back into the form model', () => {
    expect(repeatStateFromRule('FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6', '2027-03-08', 'America/New_York')).toEqual({
      freq: 'weekly',
      interval: 1,
      weekdays: [1, 4],
      end: { kind: 'count', count: 6 },
    });
  });

  it('reads a timed UNTIL instant as the local end date', () => {
    const state = repeatStateFromRule('FREQ=WEEKLY;UNTIL=20270319T130000Z', '2027-03-08', 'America/New_York');
    expect(state.end).toEqual({ kind: 'until', date: '2027-03-19' });
  });
});

describe('previewRule', () => {
  it('lists the DST-correct local times of each occurrence from the repo expander', () => {
    const rule = 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6';
    const preview = previewRule(rule, NEW_YORK_MONDAY);
    expect(preview?.total).toBe(6);
    expect(preview?.next.length).toBe(5);
    expect(preview?.next.map((o) => ('startAt' in o ? o.startAt : ''))).toEqual([
      '2027-03-08T14:00:00.000Z',
      '2027-03-11T14:00:00.000Z',
      '2027-03-15T13:00:00.000Z',
      '2027-03-18T13:00:00.000Z',
      '2027-03-22T13:00:00.000Z',
    ]);
  });

  it('has no total for a rule without an end', () => {
    expect(previewRule('FREQ=WEEKLY;BYDAY=MO', NEW_YORK_MONDAY)?.total).toBeNull();
  });
});

describe('summarizeRule', () => {
  it('describes a counted weekly series in plain language', () => {
    expect(summarizeRule('FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6', '2027-03-08', 'America/New_York')).toBe(
      'Weekly on Monday and Thursday, 6 times',
    );
  });

  it('names no weekday the rule does not state', () => {
    expect(summarizeRule('FREQ=WEEKLY;COUNT=6', '2026-12-10', 'UTC')).toBe('Weekly, 6 times');
    expect(summarizeRule('FREQ=MONTHLY;BYMONTHDAY=4;COUNT=3', '2027-03-04', 'UTC')).toBe('Monthly on day 4, 3 times');
  });

  it('describes an interval and an end date', () => {
    expect(summarizeRule('FREQ=DAILY;INTERVAL=2;UNTIL=20270319T130000Z', '2027-03-08', 'America/New_York')).toBe(
      'Every 2 days until 2027-03-19',
    );
  });
});
