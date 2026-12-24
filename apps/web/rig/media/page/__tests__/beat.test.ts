import { describe, expect, test } from 'bun:test';
import { nextBeat } from '../beat';

const PERIOD = 1000 / 15;
/** Runs the timer for 100 s. `wait` turns the wanted wait into the real one. */
function beats(wait: (ms: number) => number): number {
  let [now, due, count] = [0, 0, 0];
  while (now < 100_000) {
    count++;
    due = nextBeat(due, now, PERIOD);
    now += Math.max(0, wait(due - now));
  }
  return count;
}

describe('the beat of the pictures', () => {
  test('keeps the rate although timers are cut to whole milliseconds or come late', () => {
    expect(Math.abs(beats(Math.floor) - 1500)).toBeLessThanOrEqual(1);
    expect(Math.abs(beats((ms) => ms + 4) - 1500)).toBeLessThanOrEqual(1);
  });

  test('leaves out what a stall made it miss', () => {
    expect(nextBeat(100, 100 + 3.5 * PERIOD, PERIOD)).toBe(100 + 4 * PERIOD);
    let first = true;
    const once = (ms: number) => {
      const late = first ? 2000 : 0;
      first = false;
      return ms + late;
    };
    expect(Math.abs(beats(once) - 1470)).toBeLessThanOrEqual(1);
  });
});
