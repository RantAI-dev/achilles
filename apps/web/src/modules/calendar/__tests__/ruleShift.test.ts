import { describe, expect, it } from 'bun:test';
import type { SeriesStart } from '../../../lib/rrule';
import { shiftRuleForStart } from '../ruleShift';

const timed = (date: string): SeriesStart => ({
  kind: 'timed',
  startLocal: `${date}T10:00:00`,
  timeZone: 'UTC',
  durationMinutes: 60,
});

// 2026-12-07 is a Monday, 2026-12-08 a Tuesday, 2026-12-10 a Thursday, 2026-12-11 a Friday.
describe('shiftRuleForStart', () => {
  it('moves a Monday weekly rule to Tuesday when the date moves Monday to Tuesday', () => {
    const shifted = shiftRuleForStart('FREQ=WEEKLY;BYDAY=MO;COUNT=6', timed('2026-12-07'), timed('2026-12-08'));
    expect(shifted).toEqual({ kind: 'shifted', rule: 'FREQ=WEEKLY;BYDAY=TU;COUNT=6' });
  });

  it('replaces only the opened occurrence weekday in a multi-weekday rule', () => {
    const shifted = shiftRuleForStart('FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6', timed('2026-12-10'), timed('2026-12-11'));
    expect(shifted).toEqual({ kind: 'shifted', rule: 'FREQ=WEEKLY;BYDAY=MO,FR;COUNT=6' });
  });

  it('leaves the rule unchanged when the new date is already in the rule', () => {
    expect(shiftRuleForStart('FREQ=WEEKLY;BYDAY=MO;COUNT=6', timed('2026-12-07'), timed('2026-12-14'))).toEqual({
      kind: 'unchanged',
    });
    expect(shiftRuleForStart('FREQ=WEEKLY;BYDAY=MO;COUNT=6', timed('2026-12-07'), timed('2026-12-07'))).toEqual({
      kind: 'unchanged',
    });
  });

  it('leaves a daily rule unchanged when the date moves', () => {
    expect(shiftRuleForStart('FREQ=DAILY;COUNT=6', timed('2026-12-07'), timed('2026-12-09'))).toEqual({
      kind: 'unchanged',
    });
  });

  it('moves a monthly day-of-month rule with the new day', () => {
    const shifted = shiftRuleForStart(
      'FREQ=MONTHLY;BYMONTHDAY=15;COUNT=3',
      timed('2027-01-15'),
      timed('2027-01-20')
    );
    expect(shifted).toEqual({ kind: 'shifted', rule: 'FREQ=MONTHLY;BYMONTHDAY=20;COUNT=3' });
  });

  it('refuses a monthly ordinal-weekday rule instead of guessing', () => {
    // 2027-01-11 is the second Monday of January 2027; moving to Tuesday has no clear follow.
    const result = shiftRuleForStart('FREQ=MONTHLY;BYDAY=2MO;COUNT=3', timed('2027-01-11'), timed('2027-01-12'));
    expect(result.kind).toBe('refuse');
    if (result.kind === 'refuse') expect(result.message).toContain('cannot move');
  });

  it('refuses moving Thursday onto Monday in a MO,TH rule instead of dropping a day', () => {
    // 2026-12-14 is the Monday after Thursday 2026-12-10.
    const result = shiftRuleForStart('FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6', timed('2026-12-10'), timed('2026-12-14'));
    expect(result.kind).toBe('refuse');
    if (result.kind === 'refuse') expect(result.message).toContain('cannot move');
  });

  it('refuses moving Monday onto Thursday in a MO,TH rule', () => {
    const result = shiftRuleForStart('FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6', timed('2026-12-07'), timed('2026-12-10'));
    expect(result.kind).toBe('refuse');
  });

  it('refuses moving the 20th onto the 15th in a 15,20 day-of-month rule', () => {
    const result = shiftRuleForStart(
      'FREQ=MONTHLY;BYMONTHDAY=15,20;COUNT=4',
      timed('2027-01-20'),
      timed('2027-01-15')
    );
    expect(result.kind).toBe('refuse');
  });

  it('refuses when the opened occurrence weekday is not in the weekly rule', () => {
    const result = shiftRuleForStart('FREQ=WEEKLY;BYDAY=MO;COUNT=6', timed('2026-12-08'), timed('2026-12-09'));
    expect(result.kind).toBe('refuse');
  });
});
