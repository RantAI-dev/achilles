import { describe, expect, test } from 'bun:test';
import { lipSync } from '../lipsync';
import { pictureMetrics } from '../pictures';
import { soundGone } from '../sound';
import { audio, picture, pictures, sender, step, tones, video } from './run';

describe('a made-up run', () => {
  // 1000 ms between two new pictures, with the old one shown again meanwhile, 300 ms of silence,
  // and sound that is 100 ms later than the pictures.
  const frozen = Array.from({ length: 19 }, (_, i) => picture(3000 + i * 50, 2870));
  const events = [
    ...sender(-3000, 11_000),
    ...pictures(-1000, 3000),
    ...frozen,
    ...pictures(3950, 11_000),
    tones(-1000, 11_000, { who: (at) => (at >= 6000 && at < 6300 ? null : 3) }),
  ];
  const measured = step(0, 10_000);

  test('has 1000 ms without pictures', () => {
    const seen = pictureMetrics(events, video, measured);
    expect(Math.abs(seen.frozenMs - 1000)).toBeLessThanOrEqual(50);
    expect(Math.abs(seen.longestGapMs - 1000)).toBeLessThanOrEqual(50);
  });

  test('has 300 ms without sound', () => {
    const heard = soundGone(events, audio, measured)!;
    expect(Math.abs(heard.goneMs - 300)).toBeLessThanOrEqual(50);
    expect(heard.longestGapMs).toBe(heard.goneMs);
  });

  test('has sound 100 ms late', () => {
    const sync = lipSync(events, video, measured);
    if (sync.result !== 'ok') throw new Error(sync.result);
    expect(Math.abs(sync.medianMs + 100)).toBeLessThanOrEqual(50);
    expect(Math.abs(sync.p95Ms + 100)).toBeLessThanOrEqual(50);
    expect(Math.abs(sync.worstMs + 100)).toBeLessThanOrEqual(50);
  });
});
