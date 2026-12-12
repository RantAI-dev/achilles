// A proposal's day and times are read in a zone, not the computer's: an instant just after UTC
// midnight is still the previous evening in Los Angeles, and the picked evening converts back.
import { describe, expect, it } from 'bun:test';
import { formatProposedRange, instantRangeOf, wallClockOfInstant } from '../proposedTime';

const LA = 'America/Los_Angeles';
const START = '2026-12-12T01:30:00.000Z'; // Fri 11 Dec, 17:30 in Los Angeles
const END = '2026-12-12T02:30:00.000Z';

describe('proposal times in the zone', () => {
  it('reads an instant as the previous evening in Los Angeles', () => {
    expect(wallClockOfInstant(START, LA)).toBe('2026-12-11T17:30:00');
  });

  it('converts the picked evening back to the same instants', () => {
    expect(instantRangeOf('2026-12-11', '17:30', '18:30', LA)).toEqual({ startAt: START, endAt: END });
  });

  it('shows the proposal on the zone day', () => {
    expect(formatProposedRange(START, END, LA)).toBe('Fri 11 Dec, 17:30–18:30');
  });

  it('refuses an end at or before the start', () => {
    expect(instantRangeOf('2026-12-11', '18:30', '17:30', LA)).toBeNull();
  });
});
