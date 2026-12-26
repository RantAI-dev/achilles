import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { judgeSoak } from '../judge.ts';
import { buildPlan, plannedRests } from '../plan.ts';
import { formatReport, reportFolder } from '../report.ts';
import { judgeMemory } from '../restJudge.ts';
import { CONNECTIONS_ROW, judgeServerEnds, parseServerEnds, readServerEndsFile } from '../serverEnds.ts';
import type { Act, RowOutcome } from '../types.ts';
import { baseConfig, healthyFixture, HOUR, makeEnd, MB, MIN, ownFixture, rowOf, serverEndsOf, T0 } from './made.ts';

describe('serverEnds reader', () => {
  test('reads prefixed JSON, unquotes rooms, handles resumes and all end messages, counts bad lines', () => {
    const t = (s: number) => new Date(T0 + s * 1000).toISOString();
    const log = [
      'plain startup line without json',
      `2026-12-25T19:18:10Z {"ts":"${t(1)}","msg":"joined","participant":"PA_a","resumed":false,"room":"\\"calm\\""}`,
      `{"ts":"${t(2)}","msg":"joined","participant":"PA_a","resumed":true}`,
      `{"ts":"${t(3)}","msg":"joined","participant":"PA_b","resumed":true}`,
      `{"ts":"${t(4)}","msg":"joined","participant":"PA_b","resumed":false,"room":"office-1"}`,
      `{"ts":"${t(10)}","msg":"signalling connection closed","participant":"PA_a","code":1006,"reason":"drop"}`,
      `prefix {"ts":"${t(11)}","msg":"signalling connection lost","participant":"PA_b"}`,
      `{"ts":"${t(12)}","msg":"signalling connection closed by the client","participant":"PA_never"}`,
      '2026-12-25T19:18:15Z {"msg":"joined", broken',
      '{"ts":"not-a-date","msg":"signalling connection lost","participant":"PA_a"}',
      '[1, 2, 3]',
    ].join('\n');
    const read = parseServerEnds(log);
    expect(read.badLines).toBe(2);
    expect(read.joinedRooms.sort()).toEqual(['calm', 'office-1']);
    expect(read.ends.map((e) => [e.t - T0, e.room, e.participant, e.code, e.msg])).toEqual([
      [10_000, 'calm', 'PA_a', 1006, 'signalling connection closed'],
      [11_000, 'office-1', 'PA_b', null, 'signalling connection lost'],
      [12_000, null, 'PA_never', null, 'signalling connection closed by the client'],
    ]);
  });

  test('marks missing and unreadable files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'soak-ends-'));
    try {
      expect(readServerEndsFile(join(dir, 'nope.log')).missing).toBe(true);
      expect(readServerEndsFile(dir).unreadable).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Connections row', () => {
  const cfg = { ...baseConfig(false), recipeName: 'achilles-media test' };
  const baseActs: Act[] = [
    { t: T0 + 100_000, kind: 'office-start', room: 'office-1' },
    { t: T0 + 200_000, kind: 'office-cut', room: 'office-1' },
    { t: T0 + 220_000, kind: 'office-return', room: 'office-1' },
    { t: T0 + 300_000, kind: 'office-end', room: 'office-1' },
    { t: T0 + 400_000, kind: 'office-start', room: 'office-2' },
    { t: T0 + 450_000, kind: 'office-cut', room: 'office-2' },
    { t: T0 + 500_000, kind: 'calm-reload-start', room: 'calm', who: 'ana' },
    { t: T0 + 510_000, kind: 'calm-reload-end', room: 'calm', who: 'ana' },
    { t: T0 + 600_000, kind: 'calm-reload-start', room: 'calm', who: 'ben' },
    { t: T0 + 620_000, kind: 'calm-reload-failed', room: 'calm', who: 'ben' },
    { t: T0 + 800_000, kind: 'calm-leave', room: 'calm' },
    { t: T0 + 900_000, kind: 'drain-start' },
  ];

  test.each<[string, number, string, RowOutcome]>([
    ['1 s before office-cut', 199_000, 'office-1', 'holds'],
    ['1.001 s before office-cut', 198_999, 'office-1', 'fails'],
    ['15 s after office-return', 235_000, 'office-1', 'holds'],
    ['15.001 s after office-return', 235_001, 'office-1', 'fails'],
    ['1 s before office-end', 299_000, 'office-1', 'holds'],
    ['1.001 s before office-end', 298_999, 'office-1', 'fails'],
    ['office-cut without return runs to end', 999_000, 'office-2', 'holds'],
    ['1 s before calm-reload-start', 499_000, 'calm', 'holds'],
    ['1.001 s before calm-reload-start', 498_999, 'calm', 'fails'],
    ['5 s after calm-reload-end', 515_000, 'calm', 'holds'],
    ['5.001 s after calm-reload-end', 515_001, 'calm', 'fails'],
    ['5 s after calm-reload-failed', 625_000, 'calm', 'holds'],
    ['5.001 s after calm-reload-failed', 625_001, 'calm', 'fails'],
    ['1 s before calm-leave', 799_000, 'calm', 'holds'],
    ['1.001 s before calm-leave', 798_999, 'calm', 'fails'],
    ['1 s before drain-start', 900_000 - 1000, 'calm', 'holds'],
    ['outside window in churn room', 10_000, 'churn-1', 'holds'],
    ['outside window in overload room', 10_000, 'overload', 'holds'],
  ])('window: %s -> %s', (_label, offset, room, want) => {
    const row = judgeServerEnds(cfg, baseActs, serverEndsOf([makeEnd(T0 + offset, room, 'PA_x', 1006)]));
    expect(row.outcome).toBe(want);
  });

  test('drain-start window alone excuses calm ends from 1 s before it', () => {
    const drainOnly: Act[] = [{ t: T0 + 900_000, kind: 'drain-start' }];
    expect(judgeServerEnds(cfg, drainOnly, serverEndsOf([makeEnd(T0 + 899_000, 'calm')])).outcome).toBe('holds');
    expect(judgeServerEnds(cfg, drainOnly, serverEndsOf([makeEnd(T0 + 898_999, 'calm')])).outcome).toBe('fails');
  });

  test('fails report count, time, room, and code of the first unexpected end', () => {
    const ends = [
      makeEnd(T0 + 700_000, 'calm', 'PA_late', 1001),
      makeEnd(T0 + 150_000, 'office-1', 'PA_first', 1006),
    ];
    const row = judgeServerEnds(cfg, baseActs, serverEndsOf(ends));
    expect(row.outcome).toBe('fails');
    expect(row.firstFailureAt).toBe(T0 + 150_000);
    expect(row.detail).toContain('2 ');
    expect(row.detail).toContain('office-1');
    expect(row.detail).toContain('1006');
    expect(row.detail).toContain(new Date(T0 + 150_000).toISOString());
  });

  test('holds detail reports judged ends, 0 unasked, and other ends', () => {
    const ends = [
      makeEnd(T0 + 201_000, 'office-1'),
      makeEnd(T0 + 501_000, 'calm'),
      makeEnd(T0 + 10_000, 'churn-1'),
      makeEnd(T0 + 20_000, 'overload'),
    ];
    const row = judgeServerEnds(cfg, baseActs, serverEndsOf(ends));
    expect(row.outcome).toBe('holds');
    expect(row.detail).toContain('2 end(s)');
    expect(row.detail).toContain('0 nobody asked for');
    expect(row.detail).toContain('2 in churn/overload');
  });

  test.each<[string, Act[], ReturnType<typeof serverEndsOf> | undefined, string]>([
    ['missing log', baseActs, undefined, 'missing'],
    ['missing flag', baseActs, serverEndsOf([], ['calm'], { missing: true }), 'missing'],
    ['unreadable flag', baseActs, serverEndsOf([], ['calm'], { unreadable: true }), 'could not be read'],
    ['no calm joined line', baseActs, serverEndsOf([], ['office-1']), 'calm'],
    ['end of unknown participant', baseActs, serverEndsOf([makeEnd(T0 + 201_000, null)]), 'never joined'],
    ['unreadable JSON-like lines', baseActs, serverEndsOf([], ['calm'], { badLines: 3 }), '3'],
    ['clock step > 1 s forward', [...baseActs, { t: T0 + 10_000, kind: 'clock-step', detail: { deltaMs: 1001 } }], serverEndsOf([]), 'clock'],
    ['clock step > 1 s backward', [...baseActs, { t: T0 + 10_000, kind: 'clock-step', detail: { deltaMs: -1500 } }], serverEndsOf([]), 'clock'],
  ])('can-not-tell: %s', (_label, acts, read, needle) => {
    const row = judgeServerEnds(cfg, acts, read);
    expect(row.outcome).toBe('can-not-tell');
    expect(row.detail).toContain(needle);
  });

  test('clock step of exactly 1000 ms still holds', () => {
    const acts: Act[] = [...baseActs, { t: T0 + 10_000, kind: 'clock-step', detail: { deltaMs: 1000 } }];
    expect(judgeServerEnds(cfg, acts, serverEndsOf([makeEnd(T0 + 201_000, 'office-1')])).outcome).toBe('holds');
  });

  test('own server gets eleven rows and holds; rehearsal gets the row too; other server omits it and notes under Needs', () => {
    const own = judgeSoak(ownFixture());
    expect(own.rows).toHaveLength(11);
    expect(own.pass).toBe(true);
    for (const r of own.rows) expect(r.outcome).toBe('holds');

    const reh = ownFixture();
    reh.config = { ...baseConfig(true), recipeName: 'achilles-media test' };
    const rehReport = judgeSoak(reh);
    expect(rehReport.rows).toHaveLength(11);
    expect(rowOf(rehReport, CONNECTIONS_ROW).outcome).toBe('holds');

    const other = judgeSoak(healthyFixture());
    expect(other.rows).toHaveLength(10);
    expect(other.rows.some((r) => r.name === CONNECTIONS_ROW)).toBe(false);
    expect(other.pass).toBe(true);
    const md = formatReport(other);
    expect(md.slice(md.indexOf('## Needs'))).toContain('Connection ends: not read');
  });

  test('reportFolder reads logs/server.log for own server and flags missing log', () => {
    const dir = mkdtempSync(join(tmpdir(), 'soak-folder-'));
    try {
      const f = ownFixture();
      writeFileSync(join(dir, 'config.json'), JSON.stringify(f.config));
      writeFileSync(join(dir, 'acts.ndjson'), f.acts.map((a) => JSON.stringify(a)).join('\n'));
      writeFileSync(join(dir, 'samples.ndjson'), f.samples.map((s) => JSON.stringify(s)).join('\n'));
      writeFileSync(join(dir, 'calm-minutes.ndjson'), f.calmMinutes.map((m) => JSON.stringify(m)).join('\n'));
      writeFileSync(join(dir, 'sessions.ndjson'), f.sessions.map((s) => JSON.stringify(s)).join('\n'));
      expect(rowOf(reportFolder(dir).report, CONNECTIONS_ROW).outcome).toBe('can-not-tell');

      mkdirSync(join(dir, 'logs'));
      const logLines = [`{"ts":"${new Date(T0).toISOString()}","msg":"joined","participant":"PA_calm","resumed":false,"room":"\\"calm\\""}`];
      writeFileSync(join(dir, 'logs', 'server.log'), logLines.join('\n'));
      expect(rowOf(reportFolder(dir).report, CONNECTIONS_ROW).outcome).toBe('holds');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('corrupt acts.ndjson beyond the last line turns Connections can-not-tell', () => {
    const f = ownFixture();
    const report = judgeSoak({ ...f, unreadableFiles: [{ file: 'acts.ndjson', unreadable: 1, onlyLast: false }] });
    expect(rowOf(report, CONNECTIONS_ROW).outcome).toBe('can-not-tell');
  });
});

describe('Memory last-4-hours trend and highest reading', () => {
  const restSamplesOf = (f: ReturnType<typeof healthyFixture>) => {
    const rests = buildPlan(f.config).rests;
    return rests.map((r) => f.samples.find((s) => Math.abs(s.t - (T0 + r.end - 5000)) <= 20_000)!);
  };

  test.each<[string, number, RowOutcome]>([
    ['flat 0 MB rise', 0, 'holds'],
    ['falling -2 MB', -2, 'holds'],
    ['exact 4.0 MB rise', 4, 'holds'],
    ['4.5 MB rise fails even below overall 10 MB limit', 4.5, 'fails'],
  ])('last-4h trend: %s -> %s', (_label, riseMb, want) => {
    const f = healthyFixture();
    const lateFrom = T0 + f.config.durationMs - 4 * HOUR;
    const late = restSamplesOf(f).filter((s) => s.t >= lateFrom);
    for (let i = 0; i < late.length; i++) {
      const frac = i / (late.length - 1);
      late[i]!.server.workingSetBytes = 100 * MB + Math.floor(riseMb * MB * frac);
    }
    const row = rowOf(judgeSoak(f), 'Memory');
    expect(row.outcome).toBe(want);
    expect(row.detail).toContain('limit 4.0 MB');
  });

  test('fewer than 6 readings in the last 4 hours gives can-not-tell; 6 holds', () => {
    const buildWithRestEvery = (restEveryMs: number) => {
      const f = healthyFixture();
      f.config = { ...f.config, restEveryMs };
      const plan = buildPlan(f.config);
      f.acts = f.acts.filter((a) => a.kind !== 'rest-measure');
      for (const r of plan.rests) f.acts.push({ t: T0 + r.end - 5000, kind: 'rest-measure' });
      f.acts.sort((a, b) => a.t - b.t);
      return f;
    };
    const five = rowOf(judgeSoak(buildWithRestEvery(50 * MIN)), 'Memory');
    expect(five.outcome).toBe('can-not-tell');
    expect(five.detail).toContain('at least 6');

    const six = rowOf(judgeSoak(buildWithRestEvery(40 * MIN)), 'Memory');
    expect(six.outcome).toBe('holds');
    expect(six.detail).toContain('limit 4.0 MB');
  });

  test('plan shorter than 5 hours uses the old rule only and says so; 5 hours uses the new rule', () => {
    const short = healthyFixture();
    short.config = { ...short.config, durationMs: 4 * HOUR + 59 * MIN };
    short.acts = short.acts.filter((a) => a.t <= T0 + short.config.durationMs);
    short.samples = short.samples.filter((s) => s.t <= T0 + short.config.durationMs);
    const shortRow = judgeMemory(short.config, short.acts, short.samples, []);
    expect(shortRow.outcome).toBe('holds');
    expect(shortRow.detail).toContain('plan < 5 h');

    const five = healthyFixture();
    five.config = { ...five.config, durationMs: 5 * HOUR };
    five.acts = five.acts.filter((a) => a.t <= T0 + 5 * HOUR);
    five.samples = five.samples.filter((s) => s.t <= T0 + 5 * HOUR);
    const lateFrom = T0 + 5 * HOUR - 4 * HOUR;
    const late = plannedRests(five.config)
      .map((r) => five.samples.find((s) => Math.abs(s.t - (T0 + r.end - 5000)) <= 20_000)!)
      .filter((s) => s && s.t >= lateFrom);
    for (let i = 0; i < late.length; i++) {
      late[i]!.server.workingSetBytes = (100 + 5 * (i / (late.length - 1))) * MB;
    }
    const fiveRow = judgeMemory(five.config, five.acts, five.samples, []);
    expect(fiveRow.outcome).toBe('fails');
    expect(fiveRow.detail).toContain('limit 4.0 MB');
  });

  test('detail names highest reading across all samples with its minute', () => {
    const alt = healthyFixture();
    alt.samples.find((s) => s.t === T0 + 77 * MIN)!.server.workingSetBytes = 250 * MB;
    const row = rowOf(judgeSoak(alt), 'Memory');
    expect(row.outcome).toBe('holds');
    expect(row.detail).toContain('highest reading 250.0 MB at +77m');
    expect(row.detail).not.toContain('peak');
  });
});
