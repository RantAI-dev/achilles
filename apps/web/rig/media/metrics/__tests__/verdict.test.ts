import { describe, expect, test } from 'bun:test';
import { DELAY_MAX_MS } from '../../signal/melody';
import { judge, LIMITS, type Pair } from '../verdict';

/** Pairs whose candidate is these many ms above a reference of 1000. */
const pairs = (...over: number[]): Pair[] => over.map((d) => ({ reference: 1000, candidate: 1000 + d }));
const quiet = pairs(100, -200);
const loss = (values: Pair[], noise = quiet) => judge('loss10', 'frozenMs', values, noise, 25_000);

describe('verdict', () => {
  test('has the limits of the plan', () => {
    expect(LIMITS.rate400).toEqual({
      frozenMs: 4000,
      filledPercent: 2,
      goneMs: 1000,
      stretchedMs: 1000,
      backToTopMs: 5000,
      lipSyncMs: 40,
      lipSyncBackMs: 40,
    });
    expect(LIMITS.rate600).toEqual(LIMITS.rate400);
    expect(LIMITS.loss10).toEqual({ frozenMs: 1000, filledPercent: 1, goneMs: 500, stretchedMs: 500, lipSyncMs: 40 });
    expect(LIMITS.jitter).toEqual({ frozenMs: 2000, filledPercent: 1, goneMs: 500, stretchedMs: 500, lipSyncMs: 40 });
    expect(LIMITS.bunched).toEqual(LIMITS.jitter);
    expect(LIMITS.cut).toEqual({ backToPictureMs: 2000, backToSoundMs: 2000, lipSyncMs: 40 });
  });

  test('judges stretched sound on every step that limits the sound gone, with the same number', () => {
    for (const limits of Object.values(LIMITS)) expect(limits.stretchedMs).toBe(limits.goneMs);
  });

  test('is not worse with the median and four of five pairs inside', () => {
    expect(loss(pairs(0, 1000, 500, -300, 9000))).toEqual({
      outcome: 'not-worse',
      limit: 1000,
      differences: [0, 1000, 500, -300, 9000],
      median: 500,
      noise: 200,
    });
    expect(loss(pairs(0, 1001, 500, -300, 9000)).outcome).toBe('can-not-tell');
  });

  test('asks for four of five also when there are more than five pairs', () => {
    expect(loss(pairs(0, 0, 0, 0, 0, 9000)).outcome).toBe('not-worse');
    expect(loss(pairs(0, 0, 0, 0, 9000, 9000)).outcome).toBe('can-not-tell');
    expect(loss(pairs(0, 0, 0, 0, 0, 0, 0, 0, 9000, 9000)).outcome).toBe('not-worse');
    expect(loss(pairs(0, 0, 0, 0, 0, 0, 0, 9000, 9000, 9000)).outcome).toBe('can-not-tell');
  });

  test('is never not worse with a value that is no number', () => {
    const inside = { reference: 1000, candidate: 1000 };
    for (const bad of [{ reference: 1000, candidate: Number.NaN }, { reference: Number.NaN, candidate: 1000 }]) {
      const some = loss([inside, inside, bad, inside, inside, inside]);
      expect([some.outcome, some.median, some.differences]).toEqual(['can-not-tell', 0, [0, 0, 0, 0, 0]]);
      expect(loss(Array<Pair>(5).fill(bad))).toEqual({ outcome: 'can-not-tell', limit: 1000, differences: [], median: null, noise: 200 });
    }
    // Five pairs that are far off stay worse, but not against a noise that is not known.
    expect(loss([...pairs(5000, 5000, 5000, 5000, 5000), { reference: 1000, candidate: Number.NaN }]).outcome).toBe('worse');
    const unknown = loss(pairs(5000, 5000, 5000, 5000, 5000), pairs(100, Number.NaN));
    expect([unknown.outcome, unknown.noise]).toEqual(['can-not-tell', null]);
  });

  test('says nothing without pairs', () => {
    expect(loss([], [])).toEqual({ outcome: 'can-not-tell', limit: 1000, differences: [], median: null, noise: null });
  });

  test('is worse with the median outside the limit and above the noise', () => {
    const bad = pairs(1500, 1600, 1700, 0, 0);
    expect(loss(bad).outcome).toBe('worse');
    // The same difference between two runs of the reference: the noise swallows it.
    expect(loss(bad, pairs(100, -1500)).outcome).toBe('can-not-tell');
    expect(loss(bad, []).outcome).toBe('can-not-tell');
  });

  test('gives no verdict on fewer than five pairs', () => {
    expect(loss(pairs(0, 0, 0, 0)).outcome).toBe('can-not-tell');
    expect(loss([...pairs(0, 0, 0, 0), { reference: 1000, candidate: undefined }]).differences).toHaveLength(4);
  });

  test('counts a missing value of the server as the worst', () => {
    const never: Pair = { reference: 8000, candidate: null };
    const verdict = judge('rate400', 'backToTopMs', [never, never, never, never, never], quiet, 45_000);
    expect(verdict.differences[0]).toBe(37_000);
    expect(verdict.outcome).toBe('worse');
    expect(judge('loss10', 'filledPercent', [{ reference: 1, candidate: null }], [], 1).differences).toEqual([99]);
  });

  test('leaves a pair out in which neither server gave a value', () => {
    const neither: Pair = { reference: null, candidate: null };
    const never: Pair = { reference: 8000, candidate: null };
    const top = (values: Pair[], noise = quiet) => judge('rate400', 'backToTopMs', values, noise, 45_000);
    expect(top(Array<Pair>(5).fill(neither))).toEqual({ outcome: 'can-not-tell', limit: 5000, differences: [], median: null, noise: 200 });
    expect(top([neither, ...pairs(0, 0, 0, 0)])).toMatchObject({ outcome: 'can-not-tell', differences: [0, 0, 0, 0] });
    expect(top([neither, ...pairs(0, 0, 0, 0, 0)]).outcome).toBe('not-worse');
    // One side alone stays the worst value, for the reference too.
    expect(top([neither, never, never, never, never, never])).toMatchObject({ outcome: 'worse', differences: Array(5).fill(37_000) });
    expect(top(Array<Pair>(5).fill({ reference: null, candidate: 8000 }))).toMatchObject({ outcome: 'not-worse', median: -37_000 });
    // Among the pairs of noise it is no sign of a quiet reference either.
    expect(top(pairs(9000, 9000, 9000, 9000, 9000), [neither])).toMatchObject({ outcome: 'can-not-tell', noise: null });
    expect(top(pairs(0, 0, 0, 0, 0), [neither, ...pairs(100)]).noise).toBe(100);
  });

  test('judges lip sync by the distance from zero', () => {
    const sync = (reference: number, candidate: number) =>
      judge('clean', 'lipSyncMs', Array(5).fill({ reference, candidate }), [{ reference: 5, candidate: -10 }], 40_000);
    expect(sync(30, -60).outcome).toBe('not-worse');
    expect(sync(30, -80).outcome).toBe('worse');
    expect(sync(30, -80).noise).toBe(5);
  });

  test('wants every pair of lip sync inside the limit where the reference itself moves by more', () => {
    const one = (worst: number, noise: Pair[]) =>
      judge('clean', 'lipSyncMs', pairs(5, -10, 20, 0, worst), noise, 40_000).outcome;
    expect(one(45, pairs(30))).toBe('not-worse');
    expect(one(45, pairs(60))).toBe('can-not-tell');
    expect(one(45, [])).toBe('can-not-tell');
    expect(one(39, pairs(60))).toBe('not-worse');
    // Outside the limit, but no further than the reference from itself.
    expect(judge('clean', 'lipSyncMs', pairs(50, 50, 50, 50, 50), pairs(60), 40_000).outcome).toBe('can-not-tell');
  });

  test('judges lip sync after a slow step the same way, with never as the worst', () => {
    const back = (reference: number, candidate: number | null) =>
      judge('rate400', 'lipSyncBackMs', Array(5).fill({ reference, candidate }), quiet, 45_000);
    expect(back(30, -60).differences[0]).toBe(30);
    expect(back(30, null).differences[0]).toBe(DELAY_MAX_MS - 30);
  });

  test('limits the frozen time of a rate step per 40 s', () => {
    expect(judge('rate400', 'frozenMs', [], [], 40_000).limit).toBe(4000);
    expect(judge('rate400', 'frozenMs', [], [], 20_000).limit).toBe(2000);
    expect(() => judge('cut', 'frozenMs', [], [], 1)).toThrow();
  });
});
