import { describe, expect, test } from 'bun:test';
import type { StatsEvent } from '../../types';
import { secondSource } from '../secondSource';
import { T0 } from './run';

/** A row a second; `filled` says how many ms were filled in by then, undefined when nobody counts. */
const rows = (filled: (second: number) => number | undefined): StatsEvent[] =>
  Array.from({ length: 11 }, (_, i) => {
    const ms = filled(i);
    return {
      k: 'stats', t: T0 + i * 1000, who: 'bob', from: 'ann', source: 'microphone', dir: 'in',
      ...(ms === undefined ? {} : { concealedSamples: ms * 48 }),
    };
  });
const gap = (at: number, leftMs: number) => ({ from: T0 + at, to: T0 + at + leftMs, leftMs });
const from5 = (ms: number) => rows((second) => (second >= 5 ? ms : 0));

describe('the count of the browser next to the gaps', () => {
  test('may be 120 ms smaller for every gap', () => {
    expect(secondSource(from5(180), [gap(4200, 300)])).toBe('agrees');
    expect(secondSource(from5(179), [gap(4200, 300)])).toBe('disagrees');
    expect(secondSource(from5(360), [gap(4200, 300), gap(4600, 300)])).toBe('agrees');
    // Both read the same rows, so what was filled in for one is not there again for the other.
    expect(secondSource(from5(359), [gap(4200, 300), gap(4600, 300)])).toBe('disagrees');
    expect(secondSource(from5(0), [gap(4200, 120)])).toBe('agrees');
  });

  test('is read near a gap: sound filled in elsewhere explains nothing', () => {
    expect(secondSource(from5(900), [gap(8200, 500)])).toBe('disagrees');
    expect(secondSource(from5(900), [gap(4200, 500), gap(8200, 500)])).toBe('disagrees');
  });

  test('gives no room for what a short gap does not need', () => {
    // 20 ms are left of the second gap, which do not make 100 ms of the first one fine.
    expect(secondSource(from5(100), [gap(4200, 300), gap(4700, 20)])).toBe('disagrees');
  });

  test('begins at zero with a new receiver', () => {
    const replaced = rows((second) => (second >= 5 ? 200 : 5000));
    expect(secondSource(replaced, [gap(4200, 320)])).toBe('agrees');
    expect(secondSource(replaced, [gap(4200, 321)])).toBe('disagrees');
  });

  test('is not there when the browser does not count', () => {
    expect(secondSource([], [gap(4200, 300)])).toBe('no-counters');
    expect(secondSource(rows(() => undefined), [])).toBe('no-counters');
    expect(secondSource(rows(() => 0), [])).toBe('agrees');
  });
});
