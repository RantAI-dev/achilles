import { describe, expect, test } from 'bun:test';
import { createSoakClock } from '../clock.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const BASE = 1_700_000_000_000;

describe('monotonic soak clock', () => {
  test('stays monotonic when wall clock jumps back 10 m for an hour and forward again (P9)', () => {
    let mono = 1000;
    let wallShift = 0;
    const clock = createSoakClock({
      nowMono: () => mono,
      nowWall: () => BASE + (mono - 1000) + wallShift,
    });

    const t0 = clock.now();
    expect(t0).toBe(BASE);
    expect(clock.wallOffset()).toBe(0);

    // Jump wall clock back 10 min at hour 4.
    mono += 4 * HOUR;
    wallShift = -10 * MIN;
    expect(clock.now()).toBe(BASE + 4 * HOUR);
    expect(clock.wallOffset()).toBe(-10 * MIN);
    expect(clock.toWallIso(clock.now())).toBe(new Date(BASE + 4 * HOUR - 10 * MIN).toISOString());

    // Jump wall clock forward again at hour 5.
    mono += HOUR;
    wallShift = 0;
    expect(clock.now()).toBe(BASE + 5 * HOUR);
    expect(clock.wallOffset()).toBe(0);
  });

  test('stays monotonic when wall clock steps back 10 m until the end (P9b)', () => {
    let mono = 0;
    let wallShift = 0;
    const clock = createSoakClock({
      nowMono: () => mono,
      nowWall: () => BASE + mono + wallShift,
    });
    mono = 4 * HOUR;
    wallShift = -10 * MIN;
    mono = 8 * HOUR;
    expect(clock.now()).toBe(BASE + 8 * HOUR);
    expect(clock.wallOffset()).toBe(-10 * MIN);
    expect(clock.toWallIso(clock.now())).toBe(new Date(BASE + 8 * HOUR - 10 * MIN).toISOString());
  });
});
