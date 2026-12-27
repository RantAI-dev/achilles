import { describe, expect, test } from 'bun:test';
import { restSamples } from '../restJudge.ts';
import type { Act } from '../types.ts';
import { makeSample, restActs, T0 } from './made.ts';

const offsets = (acts: Act[], samples: ReturnType<typeof makeSample>[]) => restSamples(acts, samples).map((s) => s.t - T0);
const first = restActs({ start: 100_000, end: 190_000 });
const second = restActs({ start: 400_000, end: 490_000 });
const mark = (at: number): Act => ({ t: T0 + at, kind: 'rest-measure' });
const byTime = (acts: Act[]) => [...acts].sort((a, b) => a.t - b.t);

describe('readings at rests', () => {
  test('each rest gives one reading of its own', () => {
    expect(offsets([...first, ...second], [makeSample(184_000), makeSample(486_000)])).toEqual([184_000, 486_000]);
  });

  test('two marks in one rest are one reading', () => {
    const acts = byTime([...first, mark(170_000)]);
    expect(offsets(acts, [makeSample(170_000), makeSample(185_000)])).toEqual([170_000]);
  });

  test('a mark outside its rest, and a sample from outside, give no reading', () => {
    expect(offsets([mark(184_000)], [makeSample(184_000)])).toEqual([]);
    expect(offsets(byTime([...first, mark(200_000)]), [makeSample(200_000)])).toEqual([]);
    const short = restActs({ start: 100_000, end: 110_000 });
    expect(offsets(short, [makeSample(90_000)])).toEqual([]);
  });

  test('one sample never counts for two rests', () => {
    const acts: Act[] = [...restActs({ start: 100_000, end: 190_000 }), ...restActs({ start: 190_000, end: 280_000 }), mark(190_000)];
    expect(offsets(byTime(acts), [makeSample(190_000)])).toEqual([190_000]);
  });
});
