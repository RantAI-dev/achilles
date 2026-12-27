import { describe, expect, test } from 'bun:test';
import { gapsWithin } from '../gaps';
import { backToPicture, backToTop, newPictures, pictureMetrics } from '../pictures';
import { picture, pictures, step, T0, video } from './run';

describe('pictures', () => {
  test('counts a time once, however often it is shown', () => {
    const events = [picture(0, 1), picture(50, 1), picture(100, null), picture(150, 2)];
    expect(newPictures(events, video).map((p) => p.t - T0)).toEqual([0, 150]);
    expect(newPictures(events, { ...video, viewer: 'cleo' })).toEqual([]);
  });

  test('gives rate, unreadable share and no freeze at 4 pictures a second', () => {
    const events = [
      ...Array.from({ length: 16 }, (_, i) => picture(i * 250, i * 250)),
      picture(10, null),
      picture(20, null),
      picture(30, null),
      picture(40, null),
    ];
    const seen = pictureMetrics(events, video, step(0, 4000));
    expect(seen).toEqual({ frozenMs: 0, longestGapMs: 250, picturesPerSecond: 4, unreadableShare: 0.2 });
    expect(pictureMetrics([], video, step(0, 4000)).unreadableShare).toBeNull();
  });

  test('counts the start and the end of a step, and a track that never came', () => {
    const events = pictures(700, 2000);
    expect(pictureMetrics(events, video, step(0, 3000)).frozenMs).toBe(700 + 1050);
    expect(pictureMetrics([], video, step(0, 3000)).frozenMs).toBe(3000);
    // Dead since before the step.
    expect(pictureMetrics(pictures(0, 1000), video, step(5000, 8000)).frozenMs).toBe(3000);
  });

  test('splits a gap across a step border between the two steps', () => {
    const events = [...pictures(0, 1600), ...pictures(2450, 4000)];
    expect(pictureMetrics(events, video, step(0, 2000)).frozenMs).toBe(450);
    expect(pictureMetrics(events, video, step(2000, 4000)).frozenMs).toBe(450);
  });

  test('ignores a short gap across a border', () => {
    const spans = [0, 400].map((t) => ({ from: t, to: t }));
    expect(gapsWithin(spans, 0, 200, (ms) => ms > 500)).toEqual([]);
  });

  test('finds the first of 2 s at the top height', () => {
    const low = { height: 180 };
    const clean = step(1000, 11_000);
    const back = (events: ReturnType<typeof pictures>) => backToTop(events, video, clean, 360);
    expect(back(pictures(1000, 11_000))).toEqual({ ms: 0, never: false });
    expect(back([...pictures(1000, 4000, 80, low), ...pictures(4000, 11_000)])).toEqual({
      ms: 3000,
      never: false,
    });
    // 1.5 s at the top, then low again: does not count.
    const flapping = [
      ...pictures(1000, 2500),
      ...pictures(2500, 5000, 80, low),
      ...pictures(5000, 11_000),
    ];
    expect(back(flapping)).toEqual({ ms: 4000, never: false });
    // A freeze breaks the 2 s too.
    expect(back([...pictures(1000, 2500), ...pictures(3200, 11_000)])).toEqual({
      ms: 2200,
      never: false,
    });
    expect(back(pictures(1000, 11_000, 80, low))).toEqual({ ms: 10_000, never: true });
    expect(back([...pictures(1000, 9500, 80, low), ...pictures(9500, 11_000)])).toEqual({
      ms: 10_000,
      never: true,
    });
  });

  test('takes 2 s at the top height that end with the window', () => {
    const clean = step(1000, 11_000);
    const back = (from: number, to: number) =>
      backToTop([...pictures(1000, from, 80, { height: 180 }), ...pictures(from, to)], video, clean, 360);
    // The last picture is 1950 ms after the first, and the next one would be outside.
    expect(back(9000, 11_000)).toEqual({ ms: 8000, never: false });
    expect(back(9050, 11_000)).toEqual({ ms: 10_000, never: true });
    // Nothing new for longer than a freeze before the end: nobody knows whether it stayed.
    expect(back(9000, 10_500)).toEqual({ ms: 10_000, never: true });
  });

  test('times the first new picture after a cut, not an old one shown again', () => {
    const events = [picture(0, -80), picture(2100, -80), picture(2700, 2600)];
    expect(backToPicture(events, video, step(2000, 5000))).toEqual({ ms: 700, never: false });
    expect(backToPicture(events, video, step(3000, 5000))).toEqual({ ms: 2000, never: true });
  });
});
