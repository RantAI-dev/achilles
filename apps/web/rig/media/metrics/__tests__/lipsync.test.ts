import { describe, expect, test } from 'bun:test';
import type { RigEvent } from '../../types';
import { lipSync, lipSyncBack } from '../lipsync';
import { pictures, sender, step, T0, tones, video } from './run';

const base = [...sender(-3000, 21_000), ...pictures(-500, 20_500, 300), tones(-500, 20_500, { delay: 100 })];

/** The viewer's clock reads differently for the one sample at each of the given times. */
const jumpAt = (...times: number[]): RigEvent[] =>
  base.map((e) =>
    e.k === 'clock' && e.who === 'bob' && times.includes(e.t - T0) ? { ...e, ctx: e.ctx + 0.02 } : e,
  );

describe('lip sync', () => {
  const measured = step(0, 20_000);

  test('is plus when the picture is late', () => {
    const sync = lipSync(base, video, measured);
    if (sync.result !== 'ok') throw new Error(sync.result);
    expect(sync.seconds).toHaveLength(20);
    expect(Math.abs(sync.medianMs - 200)).toBeLessThanOrEqual(10);
  });

  test('leaves out a second in which a clock jumps', () => {
    // One stray sample moves the clock there and back: 2 of 20 seconds, still within 10%.
    const sync = lipSync(jumpAt(5000), video, measured);
    if (sync.result !== 'ok') throw new Error(sync.result);
    expect(sync.jumpShare).toBe(0.1);
    expect(sync.seconds.map((s) => (s.t - T0) / 1000)).toHaveLength(18);
    expect(sync.seconds.some((s) => s.t === T0 + 5000)).toBe(false);
  });

  test('gives no result when more than 10% of the seconds jump', () => {
    expect(lipSync(jumpAt(5000, 9000), video, measured)).toEqual({ result: 'clock', jumpShare: 0.2 });
    const unclocked = base.filter((e) => e.k !== 'clock');
    expect(lipSync(unclocked, video, measured)).toEqual({ result: 'clock', jumpShare: null });
  });

  test('tells a missing picture or sound from a bad clock', () => {
    const none = (kind: string) => lipSync(base.filter((e) => e.k !== kind), video, measured).result;
    expect(none('picture')).toBe('no-data');
    expect(none('tone')).toBe('no-data');
  });
});

describe('lip sync after a slow step', () => {
  // 500 ms off until the picture is back at 3 s, 200 ms for the 20 s after, then 800 ms.
  const events = [
    ...sender(-3000, 27_000),
    ...pictures(-500, 3000, 600),
    ...pictures(3000, 23_000, 300),
    ...pictures(23_000, 26_000, 900),
    tones(-500, 26_000, { delay: 100 }),
  ];
  const after = step(0, 26_000);

  test('is read for 20 s from when the picture is back', () => {
    const sync = lipSyncBack(events, video, after, { ms: 3000, never: false });
    if (sync.result !== 'ok') throw new Error(sync.result);
    expect(sync.seconds.map((s) => s.t)).toEqual(Array.from({ length: 20 }, (_, i) => T0 + 3000 + i * 1000));
    expect(Math.abs(sync.medianMs - 200)).toBeLessThanOrEqual(10);
  });

  test('tells a picture that never came back from a step that was too short', () => {
    const of = (ms: number, never: boolean) => lipSyncBack(events, video, after, { ms, never }).result;
    expect(of(26_000, true)).toBe('never');
    expect(of(6001, false)).toBe('short');
    expect(of(6000, false)).toBe('ok');
  });
});
