import { expect, test } from 'bun:test';
import { picture, pictures, sender, step, T0, tones, video } from '../../metrics/__tests__/run';
import type { RigEvent, StepMark } from '../../types';
import { browserFrozen, measure, strangersOn } from '../measure';

const row = (at: number, frozen?: number): RigEvent => ({
  k: 'stats', t: T0 + at, who: 'bob', from: 'ann', source: 'camera', dir: 'in', totalFreezesDuration: frozen,
});
const asked = (at: number, height: number, visible: boolean): RigEvent => ({
  k: 'asked', t: T0 + at, ...video, width: height * 2, height, visible,
});
const cut: StepMark = { ...step(3000, 6000), step: 'cut' };

test('what came back is looked for in the clean step after a fault, and only there', () => {
  const events = [
    ...sender(-4000, 13_000), ...pictures(-500, 3000), ...pictures(7000, 12_500), tones(-500, 3000), tones(6500, 12_500),
    asked(1000, 360, true), asked(2000, 720, false), asked(4000, 180, true),
  ];
  const [before, during, after] = measure(events, video, [step(0, 3000), cut, step(6000, 12_000)], 'small');
  expect(before!.back).toBeNull();
  expect(after!.back).toBeNull();
  expect(during!.back!.toPicture).toEqual({ ms: 1000, never: false });
  expect(Math.abs(during!.back!.toSound!.ms - 500)).toBeLessThanOrEqual(30);
  expect(during!.back!.toTop).toEqual({ ms: 1000, never: false });
  // A size asked for a video that is switched off does not count.
  expect([before!.askedHeight, during!.askedHeight, after!.askedHeight]).toEqual([360, 180, null]);
  expect(measure(events, video, [step(0, 3000), cut], 'small')[1]!.back).toBeNull();
});

test('another person is found in the whole run, also before the first step', () => {
  const wrong = [0, 50, 100].map((at) => picture(at, at, { saw: 9 }));
  const events = [...sender(-4000, 5000), ...wrong, picture(150, 150, { saw: 7 }), ...pictures(200, 4500), tones(0, 4500)];
  expect(strangersOn(events, video)).toEqual([
    { t: T0, saw: 9, length: 3, confirmed: true, viewer: 'bob', from: 'ann', what: 'picture' },
    { t: T0 + 150, saw: 7, length: 1, confirmed: false, viewer: 'bob', from: 'ann', what: 'picture' },
  ]);
  expect(measure(events, video, [step(1000, 4000)], 'small')[0]!.wrongPictures).toEqual([]);
});

test('lip sync after the step is looked for after a slow step only', () => {
  const events = [...sender(-4000, 13_000), ...pictures(-500, 12_500), tones(-500, 12_500)];
  const after = (name: StepMark['step']) =>
    measure(events, video, [{ ...step(0, 3000), step: name }, step(3000, 12_000)], 'small')[0]!.back!.lipSync?.result;
  // 9 s of clean network do not hold the 20 s that are read.
  expect([after('rate400'), after('cut')]).toEqual(['short', undefined]);
});

test('the browser\'s own count of frozen time starts over with a new receiver', () => {
  expect(browserFrozen([row(0, 4), row(1000, 5), row(2000, 0.5), row(3000, 0.7)], video, step(0, 3000))).toBeCloseTo(1700, 6);
  expect(browserFrozen([row(0), row(1000)], video, step(0, 3000))).toBeNull();
});

test('the lip sync of the first step begins only when the join has settled', () => {
  // 400 ms off for the first 10 s, then right.
  const events = [...sender(-4000, 18_000), ...pictures(-500, 10_000, 500), ...pictures(10_000, 16_000, 100), tones(-500, 16_000, { delay: 100 })];
  const [first, later] = measure(events, video, [step(0, 16_000), step(0, 16_000)], 'small');
  const ms = (of: typeof first) => (of!.lipSync.result === 'ok' ? of!.lipSync.medianMs : Number.NaN);
  expect(Math.abs(ms(first))).toBeLessThanOrEqual(15);
  expect(Math.abs(ms(later) - 400)).toBeLessThanOrEqual(15);
  // A first step that ends before that has no value, which is not the server's fault.
  expect(measure(events, video, [step(0, 9000)], 'small')[0]!.lipSync.result).toBe('short');
});
