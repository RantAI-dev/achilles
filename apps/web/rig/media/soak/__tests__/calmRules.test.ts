import { describe, expect, test } from 'bun:test';
import { judgeSoak } from '../judge.ts';
import { healthyFixture, HOUR, MIN, rowOf, T0 } from './made.ts';

const CALM = 'Calm room, all the time';

/** Takes the sound of `cleo` as `ana` hears it away for `goneMs` of every minute from `from` on. */
function silence(from: number, goneMs: number | null, reason: string | null = null) {
  const f = healthyFixture();
  for (const m of f.calmMinutes) {
    if (m.start < T0 + from) continue;
    const way = m.ways!.find((w) => w.viewer === 'ana' && w.from === 'cleo')!;
    way.soundGoneMs = goneMs;
    way.soundReason = reason;
  }
  return judgeSoak(f);
}

describe('sound that is gone altogether', () => {
  test('one direction silent from the seventh hour on fails', () => {
    const row = rowOf(silence(6 * HOUR, MIN), CALM);
    expect(row.outcome).toBe('fails');
    expect(row.detail).toContain('ana<-cleo carried no sound');
  });

  test('silent for the last hour of the calm room fails', () => {
    expect(rowOf(silence(7 * HOUR, 0.96 * MIN), CALM).outcome).toBe('fails');
  });

  test('40 s of a minute gone is not this fault', () => {
    expect(rowOf(silence(6 * HOUR, 40_000), CALM).outcome).toBe('holds');
  });

  test('a minute whose sound device was unsteady says nothing', () => {
    const row = rowOf(silence(6 * HOUR, null, 'unsteady-clock'), CALM);
    expect(row.outcome === 'fails').toBe(false);
  });

  test('the share is taken of the part of the minute that was judged', () => {
    const f = healthyFixture();
    const way = f.calmMinutes.at(-3)!.ways![0]!;
    way.soundGoneMs = 30_000;
    way.soundJudgedMs = 31_000;
    expect(rowOf(judgeSoak(f), CALM).outcome).toBe('fails');
  });
});
