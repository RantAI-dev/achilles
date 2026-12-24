import { describe, expect, test } from 'bun:test';
import type { RigEvent, StatsEvent } from '../../types';
import { soundGone } from '../sound';
import { audio, sender, step, T0, tones } from './run';

/** The viewer's clock loses `ms` in the second that ends at `at`; the sample at `at` shows it. */
const jump = (events: RigEvent[], at: number, ms: number): RigEvent[] =>
  events.map((e) => (e.k === 'clock' && e.who === 'bob' && e.t >= T0 + at ? { ...e, ctx: e.ctx - ms / 1000 } : e));

/** The counters of the viewer once a second, from -2 to 9 s. */
function counters(change: (at: number) => Partial<StatsEvent> | null = () => ({})): StatsEvent[] {
  return Array.from({ length: 12 }, (_, i) => (i - 2) * 1000).flatMap((at) => {
    const more = change(at);
    const row: StatsEvent = {
      k: 'stats', t: T0 + at, who: 'bob', from: 'ann', source: 'microphone', dir: 'in',
      packets: 500 + at / 20, totalSamplesReceived: 480_000 + at * 48, concealedSamples: 960, silentConcealedSamples: 0,
    };
    return more ? [{ ...row, ...more }] : [];
  });
}

/** 400 ms without sound from 3000 on. */
const gap = tones(-500, 8500, { who: (at) => (at >= 3000 && at < 3400 ? null : 3) });
const clean = [...sender(-2000, 9000), gap];
const measured = (events: RigEvent[], length = 8000) => soundGone(events, audio, step(0, length))!;
const near = (ms: number) => ms > 380 && ms < 440;

describe('a pause of the sound device', () => {
  test('takes a gap out where the clock jumped and nothing was filled in', () => {
    for (const at of [4000, 5000]) {
      const sound = measured([...jump(clean, at, 100), ...counters()]);
      expect([sound.goneMs, sound.longestGapMs]).toEqual([0, 0]);
      expect(near(sound.pausedMs)).toBe(true);
    }
  });

  test('is not made up from a gap: without a jump near it all of it is gone', () => {
    for (const events of [clean, jump(clean, 2000, 100), jump(clean, 6000, 100), jump(clean, 4000, 4)]) {
      const sound = measured([...events, ...counters()]);
      expect(near(sound.goneMs)).toBe(true);
      expect(sound.pausedMs).toBe(0);
    }
  });

  test('does not explain a gap of more than ten times the jump', () => {
    const small = measured([...jump(clean, 4000, 30), ...counters()]);
    expect([near(small.goneMs), small.pausedMs]).toEqual([true, 0]);
    expect(near(measured([...jump(clean, 4000, 50), ...counters()]).pausedMs)).toBe(true);
  });

  test('is not proven by a receiver that played less than the time that passed', () => {
    const slow = counters((at) => (at >= 4000 ? { totalSamplesReceived: 480_000 + (at - 400) * 48 } : {}));
    expect(near(measured([...clean, ...slow]).goneMs)).toBe(true);
  });

  test('takes nothing out where sound was filled in, or no receiver says that none was', () => {
    const rows: Record<string, StatsEvent[]> = {
      'filled in': counters((at) => (at >= 4000 ? { concealedSamples: 1000 } : {})),
      'filled in with silence': counters((at) => (at >= 4000 ? { concealedSamples: 1000, silentConcealedSamples: 40 } : {})),
      'a new receiver': counters((at) => (at >= 4000 ? { totalSamplesReceived: 48 * (at - 3000), packets: 1 } : {})),
      'none for a while': counters((at) => (at >= 2000 && at <= 4000 ? null : {})),
      'none after it': counters((at) => (at >= 3000 ? null : {})),
      'no counters': counters(() => ({ concealedSamples: undefined })),
      'no rows': [],
    };
    for (const [name, own] of Object.entries(rows)) {
      const sound = measured([...jump(clean, 4000, 100), ...own]);
      expect([name, near(sound.goneMs), sound.pausedMs]).toEqual([name, true, 0]);
    }
  });

  test('in more than a tenth of the seconds leaves nothing to say', () => {
    const once = [...jump(clean, 4000, 100), ...counters()];
    expect(measured(once).unsteady).toBe(true);
    // 1 of 8 seconds is too many, 1 of 12 is not.
    const long = [...jump([...sender(-2000, 13_000), tones(-500, 12_500)], 4000, 100), ...counters()];
    expect(measured(long, 12_000).unsteady).toBe(false);
    expect(measured([...clean, ...counters()]).unsteady).toBe(false);
  });
});
