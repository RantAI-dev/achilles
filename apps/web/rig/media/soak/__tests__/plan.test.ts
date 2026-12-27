import { describe, expect, test } from 'bun:test';
import { CHURN_SPEC, churnDurationSec, lkPeopleCount, OFFICE_SPEC, OVERLOAD_SPEC } from '../drivers.ts';
import { buildConfig, buildPlan, resolveCores } from '../plan.ts';

describe('buildPlan', () => {
  const full = buildConfig({ recipeName: 'lk', serverMemory: '1g', hours: 8, seed: 42, startedAt: 1_000_000 });

  test('is deterministic for a given seed and differs across seeds', () => {
    const a = buildPlan(full);
    const b = buildPlan(full);
    const c = buildPlan(buildConfig({ recipeName: 'lk', serverMemory: '1g', hours: 8, seed: 99, startedAt: 1_000_000 }));
    expect(a).toEqual(b);
    expect(a.churns).not.toEqual(c.churns);
  });

  test('keeps churn and overload out of every rest window', () => {
    const plan = buildPlan(full);
    expect(plan.rests.length).toBeGreaterThan(10);
    for (const rest of plan.rests) {
      for (const overload of plan.overloads) {
        expect(overload.start < rest.end && overload.end > rest.start).toBe(false);
      }
      for (const churn of plan.churns) {
        expect(churn.startMs < rest.end && churn.endMs > rest.start).toBe(false);
      }
    }
  });

  test('reloads two of the calm people in turn, and the third stays over six hours and then only comes back', () => {
    const { reloads } = buildPlan(full);
    expect(reloads.map((r) => r.who)).toEqual(['ana', 'ben', 'ana', 'ben', 'ana', 'ben', 'cleo']);
    expect(reloads.map((r) => r.comesBack ?? false)).toEqual([false, false, false, false, false, false, true]);
    expect(reloads.at(-1)!.startMs).toBeGreaterThan(6 * 3_600_000);
  });

  test('has office return on odd hours and stay disconnected on even hours', () => {
    const plan = buildPlan(full);
    expect(plan.offices.length).toBeGreaterThanOrEqual(4);
    for (const office of plan.offices) {
      expect(office.size).toBe(15);
      expect(office.returns).toBe(office.hour % 2 === 1);
      expect(office.returnAfterMs).toBe(12_000);
    }
  });

  test('mixes leave, kill, and cut with roughly half of cuts returning', () => {
    const plan = buildPlan(full);
    const modes = new Set(plan.churns.map((c) => c.mode));
    expect(modes.has('leave')).toBe(true);
    expect(modes.has('kill')).toBe(true);
    expect(modes.has('cut')).toBe(true);
    const cuts = plan.churns.filter((c) => c.mode === 'cut');
    const returning = cuts.filter((c) => c.returns).length;
    expect(returning).toBeGreaterThan(0);
    expect(returning).toBeLessThan(cuts.length);
  });

  test('builds a shorter rehearsal with rests, overloads, offices, and churn', () => {
    const config = buildConfig({ recipeName: 'ours', serverMemory: '1g', hours: 8, minutes: 20, seed: 7, startedAt: 0 });
    expect(config.rehearsal).toBe(true);
    expect(config.restEveryMs).toBe(5 * 60_000);
    expect(config.drainMs).toBe(2 * 60_000);
    const plan = buildPlan(config);
    expect(plan.rests.length).toBeGreaterThanOrEqual(2);
    expect(plan.overloads.length).toBeGreaterThanOrEqual(2);
    expect(plan.offices.length).toBeGreaterThanOrEqual(1);
    expect(plan.churns.length).toBeGreaterThanOrEqual(5);
    const activeEnd = config.durationMs - config.drainMs;
    for (const r of plan.rests) expect(r.end).toBeLessThanOrEqual(activeEnd);
    for (const o of plan.overloads) expect(o.end).toBeLessThanOrEqual(activeEnd);
    for (const c of plan.churns) expect(c.endMs).toBeLessThanOrEqual(activeEnd);
    for (const o of plan.offices) expect(o.endMs).toBeLessThanOrEqual(activeEnd);
  });

  test('computes lk load-test participant counts with paired audio/video publishers', () => {
    expect(lkPeopleCount(1, 1, 1)).toBe(2);
    expect(lkPeopleCount(3, 3, 4)).toBe(7);
    expect(lkPeopleCount(5, 5, 10)).toBe(15);
    expect(lkPeopleCount(3, 1, 2)).toBe(5);
    expect(lkPeopleCount(CHURN_SPEC.videoPubs, CHURN_SPEC.audioPubs, CHURN_SPEC.subs)).toBe(2);
    expect(lkPeopleCount(OVERLOAD_SPEC.videoPubs, OVERLOAD_SPEC.audioPubs, OVERLOAD_SPEC.subs)).toBe(7);
    expect(lkPeopleCount(OFFICE_SPEC.videoPubs, OFFICE_SPEC.audioPubs, OFFICE_SPEC.subs)).toBe(15);
  });

  test('churnDurationSec covers the 95 s keep-alive after a cut without return', () => {
    expect(churnDurationSec({ startMs: 0, endMs: 30_000, mode: 'cut', returns: false, returnAfterMs: 0 })).toBe(150);
    expect(churnDurationSec({ startMs: 0, endMs: 30_000, mode: 'cut', returns: true, returnAfterMs: 12_000 })).toBe(72);
    expect(churnDurationSec({ startMs: 0, endMs: 30_000, mode: 'leave', returns: false, returnAfterMs: 0 })).toBe(45);
  });

  test('resolveCores defaults to 0-3 on 4+ CPUs and throws otherwise', () => {
    expect(resolveCores(undefined, 8)).toBe('0-3');
    expect(resolveCores('2-5', 8)).toBe('2-5');
    expect(() => resolveCores(undefined, 2)).toThrow('--cores');
  });
});
