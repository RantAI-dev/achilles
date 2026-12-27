import { describe, expect, test } from 'bun:test';
import { judgeCalmAllTime, judgeCalmOverload } from '../calmJudge.ts';
import { BAD_SOUND_SHARE, MAX_BAD_MINUTES } from '../calmSound.ts';
import { judgeSoak } from '../judge.ts';
import { buildPlan } from '../plan.ts';
import { formatReport } from '../report.ts';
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

  test('40 s of one minute gone is not this fault', () => {
    const f = healthyFixture();
    f.calmMinutes.at(-3)!.ways![0]!.soundGoneMs = 40_000;
    expect(calmOf(f).outcome).toBe('holds');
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

/** A healthy run in which `ana` hears `cleo` silent for `share` of each of `count` measured minutes. */
function mostlySilent(count: number, share = BAD_SOUND_SHARE + 0.1, f: ReturnType<typeof healthyFixture> = healthyFixture()) {
  const minutes = f.calmMinutes.filter((m) => !m.reloading).filter((_, i) => i % 20 === 0).slice(0, count);
  for (const m of minutes) m.ways!.find((w) => w.viewer === 'ana' && w.from === 'cleo')!.soundGoneMs = share * MIN;
  return { f, minutes };
}

describe('sound that is mostly gone', () => {
  test('one bad minute more than allowed fails, and the detail names them', () => {
    const { f, minutes } = mostlySilent(MAX_BAD_MINUTES + 1);
    minutes.at(-1)!.ways![1]!.soundGoneMs = 0.9 * MIN;
    const row = calmOf(f);
    expect(row.outcome).toBe('fails');
    expect(row.firstFailureAt).toBe(minutes[0]!.start);
    expect(row.detail).toContain(`ana<-cleo was silent for more than ${Math.round(BAD_SOUND_SHARE * 100)}% of ${MAX_BAD_MINUTES + 1} minutes`);
    expect(row.detail).toContain('at most 90%');
  });

  test('the limits are 10 % of a minute and 3 minutes', () => {
    expect(calmOf(mostlySilent(4, 0.09).f).outcome).toBe('holds');
    expect(calmOf(mostlySilent(3, 0.11).f).outcome).toBe('holds');
    expect(calmOf(mostlySilent(4, 0.11).f).outcome).toBe('fails');
  });

  test('as many bad minutes as allowed hold, and so does a share that is not above the limit', () => {
    expect(calmOf(mostlySilent(MAX_BAD_MINUTES).f).outcome).toBe('holds');
    expect(calmOf(mostlySilent(MAX_BAD_MINUTES + 5, BAD_SOUND_SHARE).f).outcome).toBe('holds');
  });

  test('the share is taken of the part of the minute that was judged', () => {
    const { f, minutes } = mostlySilent(MAX_BAD_MINUTES + 1, BAD_SOUND_SHARE / 2);
    for (const m of minutes) m.ways!.find((w) => w.viewer === 'ana' && w.from === 'cleo')!.soundJudgedMs = MIN / 4;
    expect(calmOf(f).outcome).toBe('fails');
  });

  test('a voided minute, a minute without a value and the way of an absent person do not count', () => {
    const voided = mostlySilent(MAX_BAD_MINUTES + 1);
    voided.minutes[0]!.voided = true;
    expect(calmOf(voided.f).outcome).toBe('holds');
    const unsteady = mostlySilent(MAX_BAD_MINUTES + 1);
    const way = unsteady.minutes[0]!.ways!.find((w) => w.viewer === 'ana' && w.from === 'cleo')!;
    Object.assign(way, { soundGoneMs: null, soundReason: 'unsteady-clock' });
    expect(calmOf(unsteady.f).outcome).toBe('holds');
    const gone = mostlySilent(MAX_BAD_MINUTES + 1, BAD_SOUND_SHARE + 0.1, toldFixture());
    const lost = gone.minutes[0]!;
    gone.f.acts.push(
      { t: lost.start - 2000, kind: 'calm-reload-start', room: 'calm', who: 'cleo' },
      { t: lost.start - 1000, kind: 'calm-reload-failed', room: 'calm', who: 'cleo' },
      { t: lost.start + 90_000, kind: 'calm-reload-start', room: 'calm', who: 'cleo' },
      { t: lost.start + 100_000, kind: 'calm-reload-end', room: 'calm', who: 'cleo' },
    );
    gone.f.acts.sort((a, b) => a.t - b.t);
    expect(calmOf(gone.f).outcome).toBe('holds');
  });

  test('a folder that does not say who said it leaves the minutes of a reload out', () => {
    const f = healthyFixture();
    for (const m of f.calmMinutes.filter((each) => each.reloading)) {
      m.ways!.find((w) => w.viewer === 'ana' && w.from === 'cleo')!.soundGoneMs = MIN / 2;
    }
    expect(f.calmMinutes.filter((each) => each.reloading).length).toBeGreaterThan(MAX_BAD_MINUTES);
    expect(calmOf(f).outcome).toBe('holds');
  });

  test('a minute with a step of the clock or a fault of the rig does not count', () => {
    for (const kind of ['clock-step', 'rig-fault'] as const) {
      const { f, minutes } = mostlySilent(MAX_BAD_MINUTES + 1);
      f.acts.push({ t: minutes[0]!.start + 1000, kind, room: kind === 'rig-fault' ? 'calm' : undefined, detail: { deltaMs: 900 } });
      f.acts.sort((a, b) => a.t - b.t);
      expect(calmOf(f).outcome).toBe('holds');
    }
  });

  test('the report leaves out what has no value and what came after the leaving', () => {
    const f = healthyFixture();
    const left = f.acts.find((a) => a.kind === 'calm-leave')!.t;
    const way = (m: CalmMinute, viewer: string, from: string) => m.ways!.find((w) => w.viewer === viewer && w.from === from)!;
    for (const m of f.calmMinutes) {
      way(m, 'ben', 'cleo').soundGoneMs = 0.05 * MIN;
      Object.assign(way(m, 'cleo', 'ben'), { soundGoneMs: null, soundReason: 'unsteady-clock' });
    }
    const after = structuredClone(f.calmMinutes.at(-1)!);
    way(after, 'ben', 'ana').soundGoneMs = MIN / 2;
    f.calmMinutes.push({ ...after, start: left, end: left + MIN });
    const ways = new Map(judgeSoak(f).soundByWay!.map((w) => [w.way, w]));
    expect(ways.get('ben<-cleo')).toMatchObject({ medianShare: 0.05, highestShare: 0.05, badMinutes: 0 });
    expect(ways.has('cleo<-ben')).toBe(false);
    expect(ways.get('ben<-ana')!.badMinutes).toBe(0);
  });

  test('the report says of each way its median, its highest share and its bad minutes', () => {
    const report = judgeSoak(mostlySilent(MAX_BAD_MINUTES).f);
    const share = ((BAD_SOUND_SHARE + 0.1) * 100).toFixed(1);
    expect(formatReport(report)).toContain(`- ana<-cleo: median 0.0% silent, highest ${share}%, bad minutes ${MAX_BAD_MINUTES}`);
    expect(formatReport(report)).toContain('- ben<-ana: median 0.0% silent, highest 0.1%, bad minutes 0');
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
