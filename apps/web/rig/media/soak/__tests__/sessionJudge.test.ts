import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { judgeSoak } from '../judge.ts';
import { buildPlan } from '../plan.ts';
import { reportFolder } from '../report.ts';
import { judgeSession } from '../sessionJudge.ts';
import { forEachLine } from '../sessions.ts';
import { CLEO, healthyFixture, HOUR, MIN, rowOf, sessionLines, T0, baseConfig } from './made.ts';

const ROW = 'One session, all the time';
type Fixture = ReturnType<typeof healthyFixture>;

/** The verdict on the row after `change` made the server wrong. */
function after(change: (f: Fixture) => void) {
  const f = healthyFixture();
  change(f);
  f.sessions.sort((a, b) => a.t - b.t);
  return judgeSession(f.config, f.acts, f.sessions, f.acts.at(-1)!.t);
}

const startOf = (f: Fixture, who: string) => T0 + buildPlan(f.config).reloads.find((r) => r.who === who)!.startMs;
const says = (f: Fixture, t: number, who: string, name: string) => void f.sessions.push({ t, k: 'said', who, name });
const lookAt = (f: Fixture, at: number, k: 'self' | 'seen') => f.sessions.find((l) => l.k === k && l.t >= T0 + at)!;
const viewAt = (f: Fixture, at: number, k: 'self' | 'seen') => {
  const line = lookAt(f, at, k);
  return (line.k === 'self' ? line.me : line.k === 'seen' ? line.seen : undefined)!;
};

describe('one session, all the time', () => {
  test('holds with the length of the session and the seconds of the loss', () => {
    const whole = judgeSoak(healthyFixture());
    expect(whole.pass).toBe(true);
    const row = rowOf(whole, ROW);
    expect(row.outcome).toBe('holds');
    expect(row.detail).toBe('one session for 7 h 49 min, signalling lost and back after 1.5 s, token of 60 min, 432 min old');
  });

  test('one such look fails the whole run', () => {
    const f = healthyFixture();
    viewAt(f, 3 * HOUR, 'self').sid = 'PA_new';
    expect(judgeSoak(f).pass).toBe(false);
  });

  test('another session or another track at any look fails, whoever looks', () => {
    for (const k of ['self', 'seen'] as const) {
      const sid = after((f) => (viewAt(f, 3 * HOUR, k).sid = 'PA_new'));
      expect(sid.outcome).toBe('fails');
      const track = after((f) => (viewAt(f, 5 * HOUR, k).tracks[1]!.sid = 'TR_new'));
      expect(track.outcome).toBe('fails');
    }
    const unseen = after((f) => Object.assign(lookAt(f, 2 * HOUR, 'seen'), { seen: null }));
    expect(unseen.outcome).toBe('fails');
  });

  test('a connection that begins anew fails, also inside an excused window', () => {
    for (const name of ['disconnected', 'reconnecting']) {
      const row = after((f) => says(f, startOf(f, 'cleo') + 500, 'cleo', name));
      expect(row.outcome).toBe('fails');
      expect(row.detail).toContain(`cleo said ${name}`);
    }
  });

  test('nobody is told that cleo left, came or ended a track, also while somebody reloads', () => {
    for (const name of ['participantConnected', 'participantDisconnected', 'trackUnsubscribed']) {
      const row = after((f) => says(f, startOf(f, 'ana') + 2000, 'ben', name));
      expect(row.outcome).toBe('fails');
    }
  });

  test('who loads the page again may meet cleo anew, and nothing more', () => {
    const reloaded = (name: string) =>
      after((f) => {
        const at = startOf(f, 'ana');
        f.acts.push({ t: at, kind: 'calm-reload-start', room: 'calm', who: 'ana' });
        f.acts.push({ t: at + 5000, kind: 'calm-reload-end', room: 'calm', who: 'ana' });
        f.acts.sort((a, b) => a.t - b.t);
        says(f, at + 2000, 'ana', name);
      }).outcome;
    expect(reloaded('participantConnected')).toBe('holds');
    expect(reloaded('participantDisconnected')).toBe('fails');
  });

  test('a look that answers once the calm room has left is not judged', () => {
    const row = after((f) => f.sessions.push({ t: f.acts.find((a) => a.kind === 'calm-leave')!.t + 100, k: 'seen', who: 'ana', seen: null }));
    expect(row.outcome).toBe('holds');
  });

  test('what is said once the calm room is leaving is not judged', () => {
    const row = after((f) => says(f, f.acts.find((a) => a.kind === 'calm-leave')!.t + 100, 'cleo', 'disconnected'));
    expect(row.outcome).toBe('holds');
  });

  test('a page whose clock is 4 s behind or ahead still lost the signalling when asked, at 6 s it did not', () => {
    // The fixture ends this loss 4 s after it was asked.
    const pageAhead = (ms: number) =>
      after((f) => f.sessions.forEach((l) => (l.t += l.k === 'said' ? ms : 0))).outcome;
    expect(pageAhead(-4000)).toBe('holds');
    expect(pageAhead(4000)).toBe('holds');
    const also = (ms: number) => after((f) => says(f, startOf(f, 'cleo') + ms, 'cleo', 'signalReconnecting')).outcome;
    expect(also(-6000)).toBe('fails');
    expect(also(10_000)).toBe('fails');
  });

  test('what is said in the last seconds before the calm room leaves is the leaving', () => {
    const before = (ms: number) =>
      after((f) => says(f, f.acts.find((a) => a.kind === 'calm-leave')!.t - ms, 'cleo', 'disconnected')).outcome;
    expect(before(4000)).toBe('holds');
    expect(before(6000)).toBe('fails');
  });

  test('who joined at the start may be told of it by a page whose clock is ahead, and nothing more', () => {
    const at = (ms: number, name: string) => after((f) => says(f, T0 + ms, 'ana', name)).outcome;
    expect(at(4000, 'participantConnected')).toBe('holds');
    expect(at(6000, 'participantConnected')).toBe('fails');
    expect(at(4000, 'participantDisconnected')).toBe('fails');
  });

  test('signalling that nobody took away fails', () => {
    const row = after((f) => says(f, T0 + 3 * HOUR, 'cleo', 'signalReconnecting'));
    expect(row.outcome).toBe('fails');
  });

  const notShown = (change: (f: Fixture) => void, why: string) => {
    const row = after(change);
    expect(row.outcome).toBe('can-not-tell');
    expect(row.detail).toContain('not shown');
    expect(row.detail).toContain(why);
  };

  test('a run without session ids shows nothing', () => {
    notShown((f) => (f.sessions = f.sessions.filter((l) => l.k === 'said')), 'no session ids');
  });

  test('more than 5 minutes without a look of either kind shows nothing', () => {
    for (const k of ['self', 'seen'] as const) {
      notShown((f) => {
        f.sessions = f.sessions.filter((l) => !(l.k === k && l.t > T0 + 2 * HOUR && l.t < T0 + 2 * HOUR + 6 * MIN));
      }, 'no look');
      // A look that threw has no sid and is no look.
      notShown((f) => {
        for (const l of f.sessions) {
          if (l.k === k && l.t > T0 + 7 * HOUR) Object.assign(l, l.k === 'self' ? { me: undefined } : { seen: undefined });
        }
      }, 'no look');
    }
  });

  test('a loss of signalling that was planned and not seen shows nothing', () => {
    notShown((f) => (f.sessions = f.sessions.filter((l) => !(l.k === 'said' && l.name === 'reconnected'))), 'loss of signalling');
    notShown((f) => (f.sessions = f.sessions.filter((l) => l.k !== 'said')), 'loss of signalling');
    notShown((f) => {
      f.acts = f.acts.filter((a) => a.who !== 'cleo');
      f.sessions = f.sessions.filter((l) => !(l.k === 'said' && l.name === 'signalReconnecting'));
    }, 'loss of signalling');
  });

  test('a calm-error of cleo shows nothing', () => {
    notShown((f) => {
      f.acts.push({ t: startOf(f, 'cleo') + 3000, kind: 'calm-error', room: 'calm', who: 'cleo', detail: { error: 'late' } });
      f.acts.sort((a, b) => a.t - b.t);
    }, 'calm-error');
  });

  test('less than 6 hours in one session shows nothing, unless the run is a rehearsal', () => {
    const short = (f: Fixture) => {
      const lost = 4 * HOUR + 2 * MIN;
      f.sessions = sessionLines(5 * HOUR, lost);
      f.acts = f.acts.filter((a) => a.who !== 'cleo' && a.kind !== 'calm-leave');
      f.acts.push({ t: T0 + lost, kind: 'calm-reload-start', room: 'calm', who: 'cleo', detail: { comesBack: true } });
      f.acts.push({ t: T0 + lost + 4000, kind: 'calm-reload-end', room: 'calm', who: 'cleo', detail: { comesBack: true } });
      f.acts.push({ t: T0 + 5 * HOUR, kind: 'calm-leave', room: 'calm', people: 0 });
      f.acts.sort((a, b) => a.t - b.t);
    };
    notShown(short, 'in one session');
  });

  test('a loss that came while the first token was still good shows nothing', () => {
    const lost = 14 * MIN;
    const rowWith = (calmTokenSeconds: number | undefined) =>
      rowOf(judgeSoak({
        config: { ...baseConfig(true), calmTokenSeconds }, samples: [], calmMinutes: [],
        acts: [
          { t: T0 + lost, kind: 'calm-reload-start', room: 'calm', who: 'cleo', detail: { comesBack: true } },
          { t: T0 + lost + 4000, kind: 'calm-reload-end', room: 'calm', who: 'cleo', detail: { comesBack: true } },
          { t: T0 + 18 * MIN, kind: 'calm-leave' },
        ],
        sessions: sessionLines(18 * MIN, lost),
      }), ROW);
    expect(rowWith(600).outcome).toBe('holds');
    expect(rowWith(600).detail).toContain('token of 10 min, 14 min old');
    for (const seconds of [3600, undefined]) {
      expect(rowWith(seconds)).toMatchObject({ outcome: 'can-not-tell', detail: 'not shown: the first token was still good' });
    }
  });

  test('a short rehearsal with no loss planned holds', () => {
    const config = { ...baseConfig(true), durationMs: 10 * MIN };
    const report = judgeSoak({
      config, samples: [], calmMinutes: [],
      acts: [{ t: T0 + 8 * MIN, kind: 'calm-leave' }],
      sessions: sessionLines(8 * MIN, 0).filter((l) => l.k !== 'said'),
    });
    expect(rowOf(report, ROW).detail).toBe('one session for 0 h 7 min, no loss of signalling planned');
  });

  test('CLEO is what the fixture records', () => expect(CLEO.tracks).toHaveLength(2));
});

describe('a folder that did not record what was said', () => {
  const config = baseConfig(true);
  const state = (t: number, who: string, name: string, detail?: object) => JSON.stringify({ k: 'state', t, who, name, detail });
  const rowFor = (acts: object[], events: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'mrig-old-'));
    try {
      writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
      writeFileSync(join(dir, 'acts.ndjson'), acts.map((a) => `${JSON.stringify(a)}\n`).join(''));
      writeFileSync(join(dir, 'events.ndjson'), `${events.join('\n')}\n`);
      return rowOf(reportFolder(dir).report, ROW);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const leave = { t: T0 + 10 * MIN, kind: 'calm-leave', room: 'calm' };

  test('fails on a fault that the raw events show', () => {
    const row = rowFor([leave], [state(T0 + MIN, 'ben', 'participantDisconnected', { person: 'cleo', sid: 'x' })]);
    expect(row.outcome).toBe('fails');
    expect(row.firstFailureAt).toBe(T0 + MIN);
    expect(rowFor([leave], [state(T0 + MIN, 'ana', 'trackUnsubscribed', { from: 'cleo' })]).outcome).toBe('fails');
  });

  test('says "not shown" without one, and leaves out what is not about cleo or is outside the run', () => {
    const row = rowFor([leave], [
      state(T0 - 1000, 'ana', 'participantConnected', { person: 'cleo' }),
      state(T0 + MIN, 'ana', 'participantDisconnected', { person: 'ben' }),
      state(T0 + 11 * MIN, 'cleo', 'disconnected'),
      'not json {"k":"state"',
    ]);
    expect(row.outcome).toBe('can-not-tell');
    expect(row.detail).toContain('not shown');
  });

  test('takes what is said in the last seconds before the leaving for the leaving itself', () => {
    const left = (ms: number) => rowFor([leave], [state(T0 + 10 * MIN - ms, 'ana', 'trackUnsubscribed', { from: 'cleo' })]).outcome;
    expect(left(150)).toBe('can-not-tell');
    expect(left(4000)).toBe('can-not-tell');
    expect(left(6000)).toBe('fails');
  });

  test('sets the time of a page back onto the clock of the run', () => {
    const acts = [
      { t: T0 + MIN, kind: 'clock-step', detail: { deltaMs: 120_000 } },
      { t: T0 + 2 * MIN, kind: 'calm-reload-start', room: 'calm', who: 'ana' },
      { t: T0 + 2 * MIN + 5000, kind: 'calm-reload-end', room: 'calm', who: 'ana' },
      leave,
    ];
    const met = state(T0 + 4 * MIN + 2000, 'ana', 'participantConnected', { person: 'cleo' });
    expect(rowFor(acts, [met]).outcome).toBe('can-not-tell');
  });

  test('is read line by line, also over the ends of the pieces', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mrig-line-'));
    try {
      const lines = ['first', 'zweite Zeile mit ü and more than eight bytes', '', 'last'];
      writeFileSync(join(dir, 'f'), lines.join('\n'));
      const read: string[] = [];
      forEachLine(join(dir, 'f'), (line) => read.push(line), 8);
      expect(read).toEqual(['first', 'zweite Zeile mit ü and more than eight bytes', 'last']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
