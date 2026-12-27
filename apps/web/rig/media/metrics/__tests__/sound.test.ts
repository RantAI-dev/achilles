import { describe, expect, test } from 'bun:test';
import type { RigEvent, StatsEvent } from '../../types';
import { backToSound, filledIn, soundGone } from '../sound';
import { audio, sender, step, T0, tones } from './run';

const row = (at: number, total?: number, concealed?: number, silent?: number): StatsEvent => ({
  k: 'stats',
  t: T0 + at,
  who: 'bob',
  from: 'ann',
  source: 'microphone',
  dir: 'in',
  totalSamplesReceived: total,
  concealedSamples: concealed,
  silentConcealedSamples: silent,
});

describe('filled-in sound', () => {
  test('is concealed minus silently concealed over all samples of the step', () => {
    const rows = [row(-1000, 0, 0, 0), row(0, 1000, 100, 0), row(1000, 6000, 400, 100), row(2000, 11_000, 600, 200)];
    // From the row at 0 to the row at 2000: 500 concealed, 200 of them silent, of 10,000.
    expect(filledIn(rows, audio, step(0, 2000))).toEqual({ percent: 3 });
  });

  test('takes counters that start over as a new receiver', () => {
    const rows = [row(0, 90_000, 5000, 0), row(1000, 1000, 100, 0), row(2000, 2000, 100, 0)];
    expect(filledIn(rows, audio, step(0, 2000))).toEqual({ percent: 5 });
  });

  test('says why there is no number', () => {
    expect(filledIn([row(0, 1, 0, 0)], audio, step(0, 2000))).toEqual({ percent: null, reason: 'no-rows' });
    expect(filledIn([row(0, 1, 0), row(1000, 2, 0)], audio, step(0, 2000))).toEqual({
      percent: null,
      reason: 'no-fields',
    });
    expect(filledIn([row(0, 5, 0, 0), row(1000, 5, 0, 0)], audio, step(0, 2000))).toEqual({
      percent: null,
      reason: 'no-samples',
    });
  });
});

describe('sound gone', () => {
  const heard = (event: RigEvent) => soundGone([...sender(-2000, 9000), event], audio, step(0, 6000))!;

  test('ignores gaps under 120 ms', () => {
    const silent = (at: number) => (at >= 2000 && at < 2080 ? null : 3);
    expect(heard(tones(-500, 6500, { who: silent })).goneMs).toBe(0);
  });

  test('is the whole step for a track that is silent or absent', () => {
    expect(heard(tones(-500, 6500, { who: () => null })).goneMs).toBe(6000);
    expect(soundGone(sender(-2000, 9000), audio, step(0, 6000))!.goneMs).toBe(6000);
    expect(soundGone([], audio, step(0, 6000))).toBeNull();
  });

  test('follows a delay that moves', () => {
    // The listener falls 250 ms further behind at 3 s: only the repeated stretch is lost.
    const moved = heard(tones(-500, 6500, { delay: (at) => (at < 3000 ? 180 : 430) }));
    expect(moved.goneMs).toBeLessThan(150);
    const drifting = heard(tones(-500, 6500, { delay: (at) => 180 + at / 100 }));
    expect(drifting.goneMs).toBe(0);
  });

  test('follows an audio clock that slips several times a second', () => {
    // The listener's machine is busy from 2 to 4 s and loses 20 ms every 300 ms. All sound is there.
    const slips = (at: number) => 180 + 20 * Math.max(0, Math.min(7, Math.floor((at - 2000) / 300)));
    expect(heard(tones(-500, 6500, { delay: slips })).goneMs).toBe(0);
  });

  test('does not count another melody as sound', () => {
    const other = heard(tones(-500, 6500, { who: () => 4 }));
    expect(other.goneMs).toBeGreaterThan(5500);
  });

  test('times the first right sound after a cut', () => {
    const events = [...sender(-2000, 9000), tones(-500, 8000, { who: (at) => (at >= 1000 && at < 3400 ? null : 3) })];
    const back = backToSound(events, audio, step(3000, 8000))!;
    expect(back.never).toBe(false);
    expect(Math.abs(back.ms - 400)).toBeLessThanOrEqual(30);
    expect(backToSound(events.slice(0, -1), audio, step(3000, 8000))).toEqual({ ms: 5000, never: true });
  });
});
