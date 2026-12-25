import { describe, expect, test } from 'bun:test';
import { judgeCalmAllTime, judgeCalmOverload } from '../calmJudge.ts';
import { buildPlan } from '../plan.ts';
import type { CalmMinute } from '../types.ts';
import { healthyFixture, HOUR, MIN, T0, toldFixture } from './made.ts';

/** The calm row alone: the whole judge would take five times as long for each case. */
const calmOf = (f: ReturnType<typeof healthyFixture>) =>
  judgeCalmAllTime(f.config, f.acts, f.samples, f.calmMinutes, T0, f.acts.at(-1)!.t, []);

/** Takes the sound of `cleo` as `ana` hears it away for `goneMs` of every minute from `from` on. */
function silence(from: number, goneMs: number | null, reason: string | null = null) {
  const f = healthyFixture();
  for (const m of f.calmMinutes) {
    if (m.start < T0 + from) continue;
    const way = m.ways!.find((w) => w.viewer === 'ana' && w.from === 'cleo')!;
    way.soundGoneMs = goneMs;
    way.soundReason = reason;
  }
  return calmOf(f);
}

describe('sound that is gone altogether', () => {
  test('one direction silent from the seventh hour on fails', () => {
    const row = silence(6 * HOUR, MIN);
    expect(row.outcome).toBe('fails');
    expect(row.detail).toContain('ana<-cleo carried no sound');
  });

  test('silent for the last hour of the calm room fails', () => {
    expect(silence(7 * HOUR, 0.96 * MIN).outcome).toBe('fails');
  });

  test('40 s of a minute gone is not this fault', () => {
    expect(silence(6 * HOUR, 40_000).outcome).toBe('holds');
  });

  test('a minute whose sound device was unsteady says nothing', () => {
    const row = silence(6 * HOUR, null, 'unsteady-clock');
    expect(row.outcome === 'fails').toBe(false);
  });

  test('the share is taken of the part of the minute that was judged', () => {
    const f = healthyFixture();
    const way = f.calmMinutes.at(-3)!.ways![0]!;
    way.soundGoneMs = 30_000;
    way.soundJudgedMs = 31_000;
    expect(calmOf(f).outcome).toBe('fails');
  });
});

/** The minute of the calm room in which this reload of the plan begins. */
function reloadMinute(f: ReturnType<typeof toldFixture>, who: string): CalmMinute {
  const at = T0 + buildPlan(f.config).reloads.find((r) => r.who === who)!.startMs;
  return f.calmMinutes.find((m) => m.start <= at && m.end > at)!;
}
const dead = (m: CalmMinute, viewer: string, from: string) => {
  const way = m.ways!.find((w) => w.viewer === viewer && w.from === from)!;
  way.picturesPerSecond = 0;
  way.frozenMs = null;
};

describe('an excuse belongs to one person', () => {
  test('a run in which only the reloading person was away holds', () => {
    const f = toldFixture();
    const m = reloadMinute(f, 'ana');
    dead(m, 'ben', 'ana');
    dead(m, 'ana', 'cleo');
    m.disconnects = 1;
    expect(calmOf(f).outcome).toBe('holds');
  });

  test('what another person says in the minute of a reload counts', () => {
    const f = toldFixture();
    reloadMinute(f, 'ana').strayDisconnects = 1;
    expect(calmOf(f).outcome).toBe('fails');
    const g = toldFixture();
    const at = T0 + buildPlan(g.config).reloads[0]!.startMs;
    g.samples.find((s) => s.t >= at)!.calm = { disconnects: 0, reconnects: 1, strayDisconnects: 0, strayReconnects: 1, reloadActive: true };
    expect(calmOf(g).outcome).toBe('fails');
  });

  test('what the reloading person says stays out of the samples', () => {
    const f = toldFixture();
    const at = T0 + buildPlan(f.config).reloads[0]!.startMs;
    f.samples.find((s) => s.t >= at)!.calm = { disconnects: 1, reconnects: 1, strayDisconnects: 0, strayReconnects: 0, reloadActive: true };
    expect(calmOf(f).outcome).toBe('holds');
  });

  test('a way between the two others has to carry picture and sound in that minute too', () => {
    const f = toldFixture();
    dead(reloadMinute(f, 'ana'), 'ben', 'cleo');
    expect(calmOf(f).detail).toContain('ben<-cleo showed no new picture');
    const g = toldFixture();
    const way = reloadMinute(g, 'ana').ways!.find((w) => w.viewer === 'cleo' && w.from === 'ben')!;
    way.soundGoneMs = MIN;
    expect(calmOf(g).detail).toContain('cleo<-ben carried no sound');
  });

  test('while only the signalling is lost all six ways go on', () => {
    for (const [viewer, from] of [['ana', 'cleo'], ['cleo', 'ben']] as const) {
      const f = toldFixture();
      dead(reloadMinute(f, 'cleo'), viewer, from);
      expect(calmOf(f).outcome).toBe('fails');
    }
  });

  test('a folder that does not say who said it is judged as before', () => {
    const f = healthyFixture();
    const at = T0 + buildPlan(f.config).reloads[0]!.startMs;
    const m = f.calmMinutes.find((c) => c.start <= at && c.end > at)!;
    dead(m, 'ben', 'cleo');
    m.disconnects = 1;
    f.samples.find((s) => s.t >= at)!.calm = { disconnects: 1, reconnects: 1, reloadActive: true };
    expect(calmOf(f).outcome).toBe('holds');
  });

  test('after a reload that failed for good only the ways of that person are excused', () => {
    const gone = () => {
      const f = toldFixture();
      const end = f.acts.find((a) => a.kind === 'calm-reload-end' && a.who === 'ana')!;
      end.kind = 'calm-reload-failed';
      f.acts.push({ t: end.t, kind: 'calm-error', room: 'calm', who: 'ana', detail: { attempt: 3, error: 'no page' } });
      // Every reload of this person after it failed as well.
      f.acts = f.acts.filter((a) => !(a.who === 'ana' && a.t > end.t));
      for (const m of f.calmMinutes) if (m.start > end.t) for (const [v, o] of [['ben', 'ana'], ['ana', 'ben']] as const) dead(m, v, o);
      return { f, later: f.calmMinutes.find((m) => m.start >= T0 + 4 * HOUR + 10 * MIN)! };
    };
    expect(calmOf(gone().f).outcome).toBe('can-not-tell');
    const picture = gone();
    dead(picture.later, 'ben', 'cleo');
    expect(calmOf(picture.f).outcome).toBe('fails');
    const told = gone();
    told.later.strayReconnects = 1;
    expect(calmOf(told.f).outcome).toBe('fails');
  });
});

describe('an error of the calm room is read', () => {
  const failed = (f: ReturnType<typeof toldFixture>, who: string, after: number) => {
    const at = T0 + buildPlan(f.config).reloads.find((r) => r.who === who)!.startMs + after;
    f.acts.push({ t: at, kind: 'calm-error', room: 'calm', who, detail: { error: 'simulate refused' } });
    f.acts.sort((a, b) => a.t - b.t);
    return calmOf(f);
  };

  test('with no later success of that reload the row can not tell, and names it', () => {
    const row = failed(toldFixture(), 'cleo', 1000);
    expect(row.outcome).toBe('can-not-tell');
    expect(row.detail).toContain('simulate refused');
    const old = healthyFixture();
    old.acts.push({ t: T0 + HOUR, kind: 'calm-error', room: 'calm', who: 'ana', detail: { error: 'join boom' } });
    expect(calmOf(old).outcome).toBe('can-not-tell');
  });

  test('a later try that worked takes the error away', () => {
    expect(failed(toldFixture(), 'ana', 1000).outcome).toBe('holds');
  });
});

describe('a folder made with another plan', () => {
  test('is excused in the minute in which its reload really was', () => {
    const f = healthyFixture();
    const moved = 11 * MIN;
    for (const a of f.acts) if (a.who === 'cleo') a.t -= moved;
    f.acts.sort((a, b) => a.t - b.t);
    const at = f.acts.find((a) => a.who === 'cleo')!.t;
    Object.assign(f.calmMinutes.find((m) => m.start <= at && m.end > at)!, { voided: true, voidReason: 'reload' });
    const [, measured, expected] = /(\d+)\/(\d+) measured/.exec(calmOf(f).detail)!;
    expect(measured).toBe(expected);
  });

  test('counts the minutes beside the overload by the minute in which its reload really was', () => {
    const f = healthyFixture();
    const began = f.acts.find((a) => a.who === 'cleo')!.t;
    for (const a of f.acts) if (a.who === 'cleo') a.t -= 11 * MIN;
    f.acts.sort((a, b) => a.t - b.t);
    const minuteAt = (t: number) => f.calmMinutes.find((m) => m.start <= t && m.end > t)!;
    minuteAt(began).reloading = false;
    minuteAt(began - 11 * MIN).reloading = true;
    const { detail } = judgeCalmOverload(f.config, f.acts, f.samples, f.calmMinutes, f.acts.at(-1)!.t, []).row;
    const [, on, onExpected, off, offExpected] = /on=(\d+)\/(\d+)m off=(\d+)\/(\d+)m/.exec(detail)!;
    expect([on, off]).toEqual([onExpected, offExpected]);
  });
});
