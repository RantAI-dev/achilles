import { describe, expect, test } from 'bun:test';
import type { RigEvent } from '../../types';
import { melodyStartOf, settledStep, settling } from '../clock';
import { lipSync } from '../lipsync';
import { soundGone } from '../sound';
import { personOf } from '../watch';
import { audio, pictures, sender, step, T0, tones, video } from './run';

describe('when a melody left its sender', () => {
  test('goes by the clock of the time the sound was sent', () => {
    // The sender's clock loses 90 ms at 4 s. A sound heard at 4.1 s with 180 ms of delay left before.
    const stepped = sender(-4000, 12_000).map((e) => (e.k === 'clock' && e.who === 'ann' && e.t >= T0 + 4000 ? { ...e, ctx: e.ctx - 0.09 } : e));
    const startOf = melodyStartOf(stepped);
    expect(Math.round(startOf(3, T0 + 3000)! - (T0 - 2000))).toBe(0);
    expect(Math.round(startOf(3, T0 + 6000)! - (T0 - 2000))).toBe(90);
    const late = melodyStartOf(sender(-4000, 12_000))(3, T0);
    expect(late).not.toBeNull();
    expect(melodyStartOf(sender(-4000, 12_000).filter((e) => e.k !== 'clock'))(3, T0)).toBeNull();
  });

  test('gives the true delay also when it is longer than the time since a step of the clock', () => {
    const delay = 2500;
    const heard = tones(-500, 12_000, { delay: (at) => (at - delay < 4000 ? delay : delay + 90) });
    const stepped = sender(-4000, 12_000).map((e) => (e.k === 'clock' && e.who === 'ann' && e.t >= T0 + 4000 ? { ...e, ctx: e.ctx - 0.09 } : e));
    const sync = lipSync([...stepped, ...pictures(-500, 12_000, 100), heard], video, step(0, 12_000));
    if (sync.result !== 'ok') throw new Error(sync.result);
    // The seconds between the step of the clock and its sound are where the wrong clock would show.
    for (const { t, ms } of sync.seconds) if (t !== T0 + 6000) expect(Math.abs(ms - (100 - delay))).toBeLessThanOrEqual(12);
  });
});

describe('the first 3 s of a sound', () => {
  const young = sender(-4000, 12_000).map((e): RigEvent => (e.k === 'melody-start' ? { ...e, t: T0 + 1000 } : e));

  test('count for nothing', () => {
    expect(settledStep(young, 'ann', step(0, 10_000))).toEqual(step(4000, 10_000));
    expect(settledStep(young, 'ann', step(0, 3000))).toBeNull();
    expect(settledStep(young, 'ann', step(6000, 9000))).toEqual(step(6000, 9000));
    const events = [...young, tones(4000, 10_500)];
    expect(soundGone(events, audio, step(0, 10_000))!.goneMs).toBe(0);
    expect(soundGone(events, audio, step(0, 3000))).toBeNull();
  });

  test('leave their seconds out of the lip sync, also of a second sound', () => {
    const again: RigEvent[] = [...sender(-4000, 12_000), { k: 'melody-start', t: T0 + 5000, who: 'ann', source: 'microphone', person: 3, ctx: 5 }];
    const early = settling(again, 'ann');
    expect([4999, 5000, 7999, 8000].map((at) => early(T0 + at))).toEqual([false, true, true, false]);
    const sync = lipSync([...again, ...pictures(-500, 10_500), tones(-500, 10_500)], video, step(0, 10_000));
    if (sync.result !== 'ok') throw new Error(sync.result);
    expect(sync.seconds.map(({ t }) => (t - T0) / 1000)).toEqual([0, 1, 2, 3, 4, 8, 9]);
  });
});

test('a shared screen has another number than the camera, also when it is silent', () => {
  const events = sender(-4000, 0);
  expect(personOf(events, video)).toBe(3);
  expect(personOf(events, { from: 'ann', source: 'screen_share' })).toBe(19);
  expect(personOf(events, { from: 'bob', source: 'camera' })).toBeUndefined();
});
