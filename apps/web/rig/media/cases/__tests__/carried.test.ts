import { expect, test } from 'bun:test';
import type { RigEvent } from '../../types.ts';
import { inShort, notCarried } from '../carried.ts';

const cpu = (periods: number, throttled: number) => ({ ana: { periods, throttled, usedMs: 0 } });
const painted: RigEvent[] = Array.from({ length: 151 }, (_, i) => ({ k: 'painted', t: 1000 + i * 66, who: 'ana', source: 'camera', stamp: 0 }));
const given = {
  events: painted, from: 1000, to: 10_900, senders: [{ who: 'ana', source: 'camera' as const }], before: cpu(1000, 900), after: cpu(1100, 902),
};

test('a machine that kept up says nothing against the result', () => {
  expect(notCarried(given)).toEqual([]);
});

test('a browser that was held back since the start of the step does, whatever was before', () => {
  expect(notCarried({ ...given, after: cpu(1100, 920) })).toEqual(['the browser of ana: throttled in 20% of periods']);
});

test('so do pictures that were not painted and a page that stood still', () => {
  expect(notCarried({ ...given, events: painted.filter((_, i) => i % 5 > 0) })[0]!).toContain('painted 81%');
  expect(notCarried({ ...given, events: [...painted, { k: 'stall', t: 5000, who: 'ana', ms: 300 }] })).toEqual(['ana: stalled 300 ms']);
});

test('a hundred reasons are told as one of each kind', () => {
  expect(inShort(['hal: stalled 781 ms', 'ida: stalled 1213 ms', 'ben: stalled 204 ms', 'ben camera: painted 43% of its pictures'])).toBe(
    'hal: stalled 781 ms (and 2 more like it), ben camera: painted 43% of its pictures',
  );
});

test('every browser that was held back is named', () => {
  const both = (periods: number, throttled: number) => ({ ...cpu(periods, throttled), ben: { periods, throttled, usedMs: 0 } });
  expect(inShort(notCarried({ ...given, before: both(1000, 900), after: both(1100, 950) }))).toBe(
    'the browser of ana: throttled in 50% of periods, the browser of ben: throttled in 50% of periods',
  );
});
