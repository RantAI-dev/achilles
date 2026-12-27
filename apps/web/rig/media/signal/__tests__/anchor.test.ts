import { describe, expect, test } from 'bun:test';
import { MELODY_PERIOD_MS, melodyStartCtx } from '../anchor';
import { alignMelody, detectSymbol, melodySample } from '../melody';

const RATE = 48_000;
const NOW = 1_798_000_000_123;
/** When symbol 0 leaves, on `Date.now()`, for someone whose audio clock began `age` ms before they start. */
const startOf = (now: number, age: number) => now - age + melodyStartCtx(now, now - age) * 1000;

/** 2 s of what is heard of a person at `t`, `delay` ms after they played it. */
function heard(person: number, start: number, t: number, delay: number): number[] {
  const window = new Float32Array(RATE / 100);
  return Array.from({ length: 200 }, (_, i) => {
    const first = Math.round(((t + i * 10 - delay - start) * RATE) / 1000);
    for (let j = 0; j < window.length; j++) window[j] = melodySample(person, first + j, RATE);
    return detectSymbol(window, RATE);
  });
}

describe('the start of a melody', () => {
  test('falls on the same moments of the clock for everybody, whenever they start', () => {
    for (const late of [0, 40, 7680, 100_000, MELODY_PERIOD_MS - 1, 3 * MELODY_PERIOD_MS]) {
      for (const age of [300, 4321.5, 90_000]) {
        const start = startOf(NOW + late, age);
        expect(Math.abs(start - Math.round(start / MELODY_PERIOD_MS) * MELODY_PERIOD_MS)).toBeLessThan(0.01);
        expect(start).toBeLessThanOrEqual(NOW + late + 0.01);
        expect(start).toBeGreaterThan(NOW + late - MELODY_PERIOD_MS);
      }
    }
  });

  test('keeps two people apart who start 7.68 s after each other, and across a period', () => {
    // Without the common moment, person 2 would play exactly what person 3 plays, 7.68 s later.
    for (const later of [7680, MELODY_PERIOD_MS]) {
      const starts = new Map([[3, startOf(NOW, 5000)], [2, startOf(NOW + later, 800)]]);
      const t = NOW + later + 2000;
      for (const person of [2, 3]) {
        const found = alignMelody(heard(person, starts.get(person)!, t, 140), 10, t, (p) => starts.get(p));
        expect(found?.person).toBe(person);
        expect(Math.abs(found!.delay - 140)).toBeLessThanOrEqual(10);
      }
    }
  });
});
