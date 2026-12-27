import { expect, test } from 'bun:test';
import { picture, pictures, sender, step, T0, tones, video } from '../../metrics/__tests__/run';
import type { RigEvent } from '../../types';
import { faultRows, type FaultMarks } from '../faultRows';

const marks: FaultMarks = {
  clean: step(0, 10_000),
  hide: step(10_000, 14_000),
  silence: step(14_000, 18_000),
  delay: step(18_000, 28_000),
  rest: step(28_000, 33_000),
};
const painted = (from: number, to: number): RigEvent[] =>
  Array.from({ length: Math.ceil((to - from) / 50) }, (_, i) => ({ k: 'painted', t: T0 + from + i * 50, who: 'ann', source: 'camera', stamp: i }));

const run = (faults: { hidden: number; muted: number; late: number; rested: number }): RigEvent[] => [
  ...sender(-4000, 34_000),
  ...painted(-500, 30_000), ...painted(30_000 + faults.rested, 34_000),
  ...pictures(-500, 12_000), picture(12_000, 11_920), ...pictures(12_000 + faults.hidden, 34_000),
  // The browser played everything and filled nothing in: the page itself mutes the sound.
  ...Array.from({ length: 36 }, (_, i): RigEvent => ({
    k: 'stats', t: T0 + (i - 1) * 1000, who: 'bob', from: 'ann', source: 'microphone', dir: 'in',
    packets: 50 * i, totalSamplesReceived: 48_000 * i, concealedSamples: 0, silentConcealedSamples: 0,
  })),
  tones(-500, 34_000, {
    who: (at) => (at >= 16_000 && at < 16_000 + faults.muted ? null : 3),
    delay: (at) => (at >= 18_000 && at < 28_000 ? 180 + faults.late : 180),
  }),
];

test('known faults are found with their size, and missed ones are called wrong', () => {
  const rows = faultRows(run({ hidden: 1000, muted: 300, late: 100, rested: 2000 }), video, marks, 20);
  expect(rows.filter((row) => !row.right)).toEqual([]);
  expect(rows).toHaveLength(8);
  expect(rows.find((row) => row.what.includes('count of the browser'))!.measured).toBe('disagrees');
  const none = faultRows(run({ hidden: 50, muted: 0, late: 0, rested: 50 }), video, marks, 20);
  expect(none.map((row) => row.right)).toEqual([true, true, false, false, false, false, true, false]);
});
