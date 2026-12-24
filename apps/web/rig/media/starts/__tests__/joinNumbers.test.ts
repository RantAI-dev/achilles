import { describe, expect, test } from 'bun:test';
import type { RigEvent } from '../../types';
import { joinNumbers } from '../joinNumbers';
import { heard, melodies, start, T0 } from './made';

const row = (at: number, concealed: number): RigEvent => ({
  k: 'stats', t: T0 + at, who: 'ana', from: 'ben', source: 'microphone', dir: 'in',
  concealedSamples: concealed, silentConcealedSamples: 0, totalSamplesReceived: (at - 2000) * 48,
});
const picture = (at: number, from: string, saw: number): RigEvent => ({
  k: 'picture', t: T0 + at, viewer: 'ana', from, source: 'camera', stamp: (T0 + at) % 2 ** 24, saw, width: 640, height: 360,
});

/** Ben is heard from 2000 ms on, with 600 ms missing at 9000; cleo is never heard. */
const events: RigEvent[] = [
  ...melodies(-6000, 24_000),
  // Left over from the stay before.
  heard('cleo', -5000, -3000),
  picture(-3000, 'ben', 2),
  { k: 'state', t: T0 + 700, who: 'ana', name: 'connected' },
  heard('ben', 2000, 23_500, (at) => at >= 9000 && at < 9600),
  picture(1500, 'ben', 3),
  picture(2500, 'ben', 2),
];
for (let at = 2500; at <= 23_000; at += 1000) events.push(row(at, at < 9000 ? 960 : 960 + 4800));

describe('the numbers of one join', () => {
  const numbers = joinNumbers(events, start(0, 22_000));
  const [ben, cleo] = numbers.heard;

  test('count from the command to the connection, the first melody and the first picture of the right person', () => {
    expect(numbers.connectedMs).toBe(700);
    expect(Math.abs(ben!.soundMs! - 2000)).toBeLessThan(60);
    expect(ben!.pictureMs).toBe(2500);
  });

  test('take a stretched tone for the first sound, and count it as a gap until the melody is there', () => {
    const blip: RigEvent = { ...heard('ben', 600, 700, () => true), symbols: [-1, 4, 4, -1, -1, -1, -1, -1, -1, -1] };
    const stretched: RigEvent = { ...heard('ben', 1000, 2000, () => true), symbols: Array<number>(100).fill(4) };
    const early = joinNumbers([...events, blip, stretched], start(0, 21_000)).heard[0]!;
    expect(early.soundMs).toBe(1000);
    // A held tone agrees with the melody for a symbol now and then, which cuts the gap into pieces.
    expect(early.windows[0]!.longestGapMs!).toBeGreaterThan(400);
  });

  test('give filled-in sound and the longest gap for 0 to 5, 5 to 10 and 10 to 20 s after the first sound', () => {
    const [first, second, third] = ben!.windows;
    // What was filled in before the first row of the new receiver counts too.
    expect(first!.filledPercent).toBeCloseTo((960 * 100) / 216_000, 3);
    expect(second!.filledPercent).toBeCloseTo(2, 3);
    expect(third!.filledPercent).toBe(0);
    expect(Math.abs(second!.longestGapMs! - 600)).toBeLessThan(60);
    expect(first!.longestGapMs).toBe(0);
    expect(third!.longestGapMs).toBe(0);
  });

  test('say nothing about somebody who was not heard, whatever the stay before left behind', () => {
    expect(cleo).toEqual({
      from: 'cleo', soundMs: null, pictureMs: null,
      windows: [0, 1, 2].map(() => ({ filledPercent: null, longestGapMs: null })),
    });
  });

  test('count no connection, first sound or first picture that begins after the stay', () => {
    const late: RigEvent[] = [
      ...melodies(-6000, 12_000),
      { k: 'state', t: T0 + 8300, who: 'ana', name: 'connected' },
      // The piece begins inside the stay, the sound in it after the end.
      heard('ben', 7000, 9500, (at) => at < 8500),
      picture(8600, 'ben', 2),
    ];
    const after = joinNumbers(late, start(0, 8000));
    expect([after.connectedMs, after.heard[0]!.soundMs, after.heard[0]!.pictureMs]).toEqual([null, null, null]);
    const within = joinNumbers(late, start(0, 9000));
    expect([within.connectedMs, within.heard[0]!.pictureMs]).toEqual([8300, 8600]);
    expect(Math.abs(within.heard[0]!.soundMs! - 8500)).toBeLessThan(60);
  });

  test('leave out a stretch the stay did not reach', () => {
    const short = joinNumbers(events, start(0, 8000)).heard[0]!;
    expect(short.windows.map(({ longestGapMs }) => longestGapMs === null)).toEqual([false, true, true]);
  });
});
