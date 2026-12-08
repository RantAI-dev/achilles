// Splitting a series at an occurrence, for "this and following" edits (docs/calendar-meetings.md
// "Calendar"): COUNT is recounted, and an unbounded rule ends at the occurrence before the split.
import { describe, expect, it } from 'bun:test';
import { canonicalRule, parseRule, type SeriesStart } from '../rrule';
import { formatCompactUtc, splitRuleAt } from '../rrule/split';

const weeklyJakarta: SeriesStart = { kind: 'timed', startLocal: '2027-01-04T10:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60 };

function ruleOf(raw: string, start: SeriesStart) {
  const parsed = parseRule(raw, start, false);
  if (!parsed.ok) throw new Error(`fixture rule rejected: ${parsed.code}`);
  return parsed.rule;
}

describe('splitRuleAt', () => {
  it('recounts COUNT: the head keeps the occurrences before the split, the tail the rest', () => {
    const rule = ruleOf('FREQ=WEEKLY;COUNT=6', weeklyJakarta);
    // Occurrence 3 is Monday 2027-01-25 10:00 Jakarta, which is 03:00Z.
    const split = splitRuleAt(rule, weeklyJakarta, Date.parse('2027-01-25T03:00:00.000Z'));
    expect(split.head && canonicalRule(split.head)).toBe('FREQ=WEEKLY;COUNT=3');
    expect(split.tail && canonicalRule(split.tail)).toBe('FREQ=WEEKLY;COUNT=3');
  });

  it('leaves no head when the split is the first occurrence, and no tail when it is past the last', () => {
    const rule = ruleOf('FREQ=WEEKLY;COUNT=2', weeklyJakarta);
    const first = splitRuleAt(rule, weeklyJakarta, Date.parse('2027-01-04T03:00:00.000Z'));
    expect(first.head).toBeNull();
    expect(first.tail && canonicalRule(first.tail)).toBe('FREQ=WEEKLY;COUNT=2');
    const after = splitRuleAt(rule, weeklyJakarta, Date.parse('2027-02-01T03:00:00.000Z'));
    expect(after.head && canonicalRule(after.head)).toBe('FREQ=WEEKLY;COUNT=2');
    expect(after.tail).toBeNull();
  });

  it('caps an unbounded rule with UNTIL in compact UTC at the occurrence before the split', () => {
    const rule = ruleOf('FREQ=WEEKLY', weeklyJakarta);
    const split = splitRuleAt(rule, weeklyJakarta, Date.parse('2027-01-18T03:00:00.000Z'));
    expect(split.head && canonicalRule(split.head)).toBe('FREQ=WEEKLY;UNTIL=20270111T030000Z');
    expect(split.tail && canonicalRule(split.tail)).toBe('FREQ=WEEKLY');
  });

  it('caps an all-day unbounded rule with a date UNTIL', () => {
    const allDay: SeriesStart = { kind: 'allDay', startOn: '2027-01-04', endOn: '2027-01-04' };
    const rule = ruleOf('FREQ=WEEKLY', allDay);
    const split = splitRuleAt(rule, allDay, Date.parse('2027-01-18T00:00:00.000Z'));
    expect(split.head && canonicalRule(split.head)).toBe('FREQ=WEEKLY;UNTIL=20270111');
  });

  it('formats compact UTC instants with no fractional seconds', () => {
    expect(formatCompactUtc(Date.parse('2027-01-11T03:00:00.000Z'))).toBe('20270111T030000Z');
  });
});
