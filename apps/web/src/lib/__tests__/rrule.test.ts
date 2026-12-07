// The RRULE subset over the fixture shared with Rust (`crates/achilles-calendar/tests/rrule_fixture.rs`,
// docs/calendar-meetings.md "Calendar"). Both languages must give these exact occurrences and error
// codes; the expected values come from an independent Python `zoneinfo` oracle. Written by the lead
// before the build; do not edit to make them pass.
import { describe, expect, it } from 'bun:test';
import { canonicalRule, expandRule, parseRule, type Occurrence, type SeriesStart, type Window } from '../rrule';
import fixture from './fixtures/rrule-cases.json';

interface FixtureCase {
  name: string;
  input: {
    rrule: string;
    startLocal?: string;
    timeZone?: string;
    durationMinutes?: number;
    startOn?: string;
    endOn?: string;
    hasRoom: boolean;
    mode?: 'stored';
  };
  window?: { fromAt?: string; toAt?: string; fromOn?: string; toOn?: string };
  expect: { error?: string; canonical?: string; occurrences?: Occurrence[] };
}

const cases = (fixture as { cases: FixtureCase[] }).cases;

function startOf(input: FixtureCase['input']): SeriesStart {
  if (input.startOn !== undefined) return { kind: 'allDay', startOn: input.startOn, endOn: input.endOn ?? input.startOn };
  return { kind: 'timed', startLocal: input.startLocal ?? '', timeZone: input.timeZone ?? '', durationMinutes: input.durationMinutes ?? 0 };
}

function windowOf(c: FixtureCase): Window | undefined {
  if (!c.window) return undefined;
  if (c.window.fromOn !== undefined) return { fromOn: c.window.fromOn, toOn: c.window.toOn ?? '' };
  return { fromAt: c.window.fromAt ?? '', toAt: c.window.toAt ?? '' };
}

describe('shared RRULE fixture', () => {
  it('is not trivially small', () => {
    expect(cases.length).toBeGreaterThanOrEqual(80);
    expect(cases.filter((c) => c.expect.error !== undefined).length).toBeGreaterThanOrEqual(40);
  });

  for (const c of cases) {
    it(c.name, () => {
      const start = startOf(c.input);
      // Input mode applies the limits a client must meet; stored mode reads a rule the server wrote.
      const mode = c.input.mode ?? 'input';
      const parsed = parseRule(c.input.rrule, start, c.input.hasRoom, mode);
      if (c.expect.error !== undefined) {
        expect(parsed.ok ? `rule ${canonicalRule(parsed.rule)}` : parsed.code).toBe(c.expect.error);
        return;
      }
      if (!parsed.ok) throw new Error(`unexpected error ${parsed.code}`);
      const window = windowOf(c);
      const got = expandRule(parsed.rule, start, window);
      expect(got).toEqual(c.expect.occurrences ?? []);
      const canonical = canonicalRule(parsed.rule);
      expect(canonical).toBe(c.expect.canonical ?? '');
      // The stored form must read back as the same series.
      const again = parseRule(canonical, start, c.input.hasRoom, mode);
      if (!again.ok) throw new Error(`canonical form ${canonical} fails with ${again.code}`);
      expect(expandRule(again.rule, start, window)).toEqual(got);
    });
  }
});

describe('expandRule', () => {
  const start: SeriesStart = { kind: 'timed', startLocal: '2000-01-01T09:00:00', timeZone: 'Europe/London', durationMinutes: 60 };

  it('returns nothing for an unbounded rule without a window', () => {
    const parsed = parseRule('FREQ=DAILY', start, false);
    if (!parsed.ok) throw new Error(parsed.code);
    expect(expandRule(parsed.rule, start)).toEqual([]);
  });

  it('reads a daily series from 2000 in a 2099 window quickly', () => {
    const parsed = parseRule('FREQ=DAILY', start, false);
    if (!parsed.ok) throw new Error(parsed.code);
    const window = { fromAt: '2099-06-01T00:00:00.000Z', toAt: '2099-09-02T00:00:00.000Z' };
    const began = performance.now();
    for (let i = 0; i < 20; i++) expect(expandRule(parsed.rule, start, window)).toHaveLength(93);
    // Walking 36,000 days through Intl on every read would not fit.
    expect(performance.now() - began).toBeLessThan(2_000);
  });
});
