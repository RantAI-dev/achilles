/** A rehearsal long enough for a page that loads again late. */
import { describe, expect, test } from 'bun:test';
import { judgeSoak } from '../judge.ts';
import { buildConfig, buildPlan, minuteContext } from '../plan.ts';
import { formatReport } from '../report.ts';
import type { Act, CalmMinute, SoakConfig, Span } from '../types.ts';
import { rowOf, sixGoodWays, T0 } from './made.ts';

const MIN = 60_000;
const config = (minutes: number, seed = 1) =>
  buildConfig({ recipeName: 'x', serverMemory: '1g', hours: 8, minutes, seed, startedAt: T0 });
const touches = (a: Span, b: Span) => a.start < b.end && a.end > b.start;
const spanOf = (r: { startMs: number; endMs: number }) => ({ start: r.startMs, end: r.endMs });

describe('the plan of a rehearsal of 28 minutes or more', () => {
  test('loads ana early, loses the signalling of cleo after 11 minutes and loads ana again after 23', () => {
    for (const [minutes, seed] of [[28, 1], [28, 7], [28, 42], [30, 3], [45, 9], [60, 5]] as const) {
      const c = config(minutes, seed);
      const plan = buildPlan(c);
      expect(plan.reloads.map((r) => [r.who, r.comesBack ?? false])).toEqual([['ana', false], ['cleo', true], ['ana', false]]);
      const [early, loss, late] = plan.reloads as [(typeof plan.reloads)[0], (typeof plan.reloads)[0], (typeof plan.reloads)[0]];
      expect(early.startMs).toBeLessThan(8 * MIN);
      // The token of 10 minutes is over by then.
      expect(loss.startMs).toBeGreaterThanOrEqual(11 * MIN);
      expect(late.startMs).toBeGreaterThanOrEqual(23 * MIN);
      expect(loss.endMs).toBeLessThanOrEqual(late.startMs);
      expect(c.durationMs - c.drainMs - late.startMs).toBeGreaterThanOrEqual(3 * MIN);
      for (const r of [loss, late]) {
        for (const load of [...plan.overloads, ...plan.rests]) expect(touches(spanOf(r), load)).toBe(false);
        const points = plan.offices.flatMap((o) => [o.joinMs, o.cutMs, ...(o.returns ? [o.cutMs + o.returnAfterMs] : []), o.endMs]);
        const away = [...plan.overloads, ...plan.rests, ...points.map((t) => ({ start: t, end: t }))]
          .map((s) => Math.max(s.start - r.endMs, r.startMs - s.end, 0));
        expect(r.distanceMs).toBe(Math.min(...away));
      }
    }
  });

  test('the late page has 2 minutes without overload, and the loss is 30 s away from one with the first token over', () => {
    for (const minutes of [28, 29, 30]) {
      for (const seed of [1, 7, 42]) {
        const c = config(minutes, seed);
        const plan = buildPlan(c);
        const [, loss, late] = plan.reloads as [(typeof plan.reloads)[0], (typeof plan.reloads)[0], (typeof plan.reloads)[0]];
        expect(loss.startMs).toBeGreaterThan(c.calmTokenSeconds! * 1000);
        expect(loss.distanceMs).toBeGreaterThanOrEqual(30_000);
        expect(late.distanceMs).toBeGreaterThanOrEqual(30_000);
        const seen = { start: late.startMs, end: late.startMs + 2 * MIN };
        for (const load of plan.overloads) expect(touches(seen, load)).toBe(false);
      }
    }
  });

  test('a shorter rehearsal is planned as before', () => {
    for (const minutes of [20, 27]) {
      const { reloads } = buildPlan(config(minutes));
      expect(reloads.filter((r) => r.who === 'ana' && r.startMs >= 23 * MIN)).toHaveLength(0);
    }
    expect(buildPlan(config(20)).reloads.map((r) => [r.who, r.startMs, r.comesBack ?? false]))
      .toEqual([['ana', 395_000, false], ['cleo', 840_000, true]]);
  });
});

describe('a folder from before the late page', () => {
  test('is planned as it was run', () => {
    const { latePage: _, ...before } = config(28);
    expect(buildPlan(before).reloads.map((r) => [r.who, r.startMs / 1000, r.comesBack ?? false]))
      .toEqual([['ana', 395, false], ['ben', 720, false], ['ana', 1080, false], ['cleo', 1440, true]]);
  });
});

/** A rehearsal as its folder tells it: `change` makes what the calm room saw wrong. */
function rehearsal(c: SoakConfig, change?: (m: CalmMinute, late: number) => void) {
  const plan = buildPlan(c);
  const leaveAt = c.durationMs - c.drainMs;
  const late = plan.reloads.findLast((r) => !r.comesBack)!;
  if (change) expect(late.startMs).toBeGreaterThanOrEqual(23 * MIN);
  const acts: Act[] = [{ t: T0, kind: 'start' }, { t: T0 + leaveAt, kind: 'calm-leave' }, { t: T0 + c.durationMs, kind: 'end' }];
  for (const r of plan.reloads) {
    const detail = r.comesBack ? { detail: { comesBack: true } } : {};
    acts.push({ t: T0 + r.startMs, kind: 'calm-reload-start', room: 'calm', who: r.who, ...detail });
    acts.push({ t: T0 + r.startMs + 5000, kind: 'calm-reload-end', room: 'calm', who: r.who, ...detail });
  }
  acts.sort((a, b) => a.t - b.t);
  const calmMinutes = Array.from({ length: leaveAt / MIN }, (_, i): CalmMinute => {
    const ctx = minuteContext(plan, i * MIN, (i + 1) * MIN);
    const minute: CalmMinute = {
      start: T0 + i * MIN, end: T0 + (i + 1) * MIN, overloadOn: ctx.overloadState === 'on', overloadState: ctx.overloadState,
      resting: ctx.resting, reloading: ctx.reloading, browserThrottledShare: 0, frozenMs: 100, soundGoneMs: 20,
      ways: sixGoodWays(), disconnects: 0, reconnects: 0, strayDisconnects: 0, strayReconnects: 0,
    };
    change?.(minute, T0 + late.startMs);
    return minute;
  });
  return judgeSoak({ config: c, acts, samples: [], calmMinutes });
}

describe('the late page', () => {
  const CALM = 'Calm room, all the time';

  test('a new page that gets nothing of the older people fails, and the way is named', () => {
    const report = rehearsal(config(28), (m, late) => {
      if (m.start < late + MIN) return;
      for (const w of m.ways!.filter((each) => each.viewer === 'ana')) Object.assign(w, { picturesPerSecond: 0, frozenMs: null, soundGoneMs: MIN });
    });
    expect(rowOf(report, CALM)).toMatchObject({ outcome: 'fails' });
    expect(rowOf(report, CALM).detail).toContain('ana<-ben showed no new picture');
    const silent = rehearsal(config(28), (m, late) => {
      if (m.start >= late + MIN) m.ways!.find((w) => w.viewer === 'ana' && w.from === 'ben')!.soundGoneMs = MIN;
    });
    expect(rowOf(silent, CALM).detail).toContain('ana<-ben carried no sound');
  });

  test('the report of a rehearsal says when no late page was tried', () => {
    const line = 'No late page was tried';
    expect(formatReport(rehearsal(config(28))).includes(line)).toBe(false);
    expect(formatReport(rehearsal(config(20)))).toContain(line);
    // Only the signalling is lost after 23 minutes here, which loads no page.
    expect(formatReport(rehearsal(config(27)))).toContain(line);
    const long = buildConfig({ recipeName: 'x', serverMemory: '1g', hours: 8, seed: 1, startedAt: T0 });
    expect(formatReport(judgeSoak({ config: long, acts: [], samples: [], calmMinutes: [] })).includes(line)).toBe(false);
  });
});
