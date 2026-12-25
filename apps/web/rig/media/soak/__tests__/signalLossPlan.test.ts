import { describe, expect, test } from 'bun:test';
import { buildConfig, buildPlan } from '../plan.ts';
import { placeSignalLoss } from '../signalLoss.ts';
import type { SoakConfig, SoakPlan, Span } from '../types.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const given = { recipeName: 'x', serverMemory: '1g', hours: 8, seed: 42, startedAt: 0 };
const full = buildConfig(given);

/** How far the window of the loss is from everything that loads the server or starts anew. */
function distance(plan: SoakPlan, window: Span): number {
  const spans = [...plan.overloads, ...plan.rests];
  const points = plan.offices.flatMap((o) =>
    [o.joinMs, o.cutMs, ...(o.returns ? [o.cutMs + o.returnAfterMs] : []), o.endMs].map((t) => ({ start: t, end: t })),
  );
  return Math.min(...[...spans, ...points].map((b) => Math.max(b.start - window.end, window.start - b.end, 0)));
}
const lossOf = (config: SoakConfig) => buildPlan(config).reloads.find((r) => r.comesBack)!;
const windowOf = (loss: { startMs: number; endMs: number }): Span => ({ start: loss.startMs, end: loss.endMs });

describe('where the signalling is lost', () => {
  test('after more than 6 hours, 2 minutes away from overload, rest and office', () => {
    const plan = buildPlan(full);
    const loss = lossOf(full);
    expect(loss.startMs).toBeGreaterThan(6 * HOUR);
    expect(distance(plan, windowOf(loss))).toBeGreaterThanOrEqual(2 * MIN);
    expect(loss.distanceMs).toBe(distance(plan, windowOf(loss)));
    expect(loss.endMs).toBeLessThanOrEqual(full.durationMs - full.drainMs);
  });

  test('keeps away from every moment of an office', () => {
    // Three minutes between two moments hold no minute that is 2 minutes away from both.
    const at = (minutes: number) => 6 * HOUR + minutes * MIN;
    const office = { joinMs: at(1), cutMs: at(4), returns: true, returnAfterMs: 3 * MIN, endMs: at(10) };
    const offices = [{ ...office, room: 'office', size: 15 }];
    expect(placeSignalLoss(full, 6 * HOUR, [], [], offices)).toEqual({ startMs: at(12), distanceMs: 2 * MIN });
  });

  test('a run that has no such place is not planned', () => {
    // Pieces of 4 minutes without overload can not hold a minute that is 2 minutes away from both ends.
    expect(() => buildPlan({ ...full, overloadOffMs: 4 * MIN })).toThrow('no place');
    expect(() => buildPlan(buildConfig({ ...given, hours: 5 }))).toThrow('no place');
    // Two hours hold one reload only, which loads the page again.
    expect(() => buildPlan(buildConfig({ ...given, hours: 2 }))).toThrow('no place where the signalling can be lost, 120 s');
  });

  test('a rehearsal takes the place with the most distance and says how much that is', () => {
    const config = buildConfig({ ...given, minutes: 20, seed: 7 });
    const plan = buildPlan(config);
    const loss = lossOf(config);
    for (const o of plan.overloads) expect(loss.startMs < o.end && loss.endMs > o.start).toBe(false);
    expect(loss.distanceMs).toBe(distance(plan, windowOf(loss)));
    expect(loss.distanceMs!).toBeLessThan(30_000);
  });

  test('a rehearsal with no free minute is still planned', () => {
    expect(lossOf(buildConfig({ ...given, minutes: 15 })).distanceMs).toBe(0);
  });

  test('a run with one reload only loads that person again', () => {
    const { reloads } = buildPlan(buildConfig({ ...given, minutes: 10 }));
    expect(reloads.map((r) => [r.who, r.comesBack ?? false])).toEqual([['ana', false]]);
  });
});
