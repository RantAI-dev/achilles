import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { judgeSoak } from '../judge.ts';
import { buildConfig } from '../plan.ts';
import { formatReport, reportFolder } from '../report.ts';
import type { Act, CalmMinute, Sample, SoakConfig, SoakReport } from '../types.ts';

const MB = 1024 * 1024;
const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = 1_700_000_000_000;

function baseConfig(rehearsal = false): SoakConfig {
  return buildConfig({
    recipeName: 'test-server',
    serverMemory: '1g',
    hours: 8,
    minutes: rehearsal ? 20 : undefined,
    seed: 1,
    startedAt: T0,
  });
}

function makeSample(offsetMs: number, more: Partial<Sample> = {}): Sample {
  return {
    t: T0 + offsetMs,
    phase: { overloadOn: false, resting: false, calmReloading: null, officeCut: null },
    load1: 1.5,
    freeMemoryMb: 3500,
    freeDiskGb: 30,
    dockerFreeDiskGb: 30,
    totalContainerMemoryMb: 900,
    totalContainerCpuMs: Math.round(offsetMs * 0.5),
    browserThrottledShare: 0,
    serverThrottledShare: 0,
    throttledByContainer: { ana: 0, server: 0 },
    server: {
      memoryBytes: 120 * MB,
      fileCacheBytes: 20 * MB,
      workingSetBytes: 100 * MB,
      cpuMs: Math.round(offsetMs * 0.2),
      openFiles: 40,
      threads: 18,
      pid: 123,
      restarts: 0,
      running: true,
      panicLines: 0,
    },
    apiRooms: [{ name: 'calm', people: 3 }],
    expectedRooms: ['calm'],
    expectedPeopleByRoom: { calm: 3 },
    joinsSinceStart: Math.floor(offsetMs / MIN),
    returnsSinceStart: Math.floor(offsetMs / (10 * MIN)),
    calm: { disconnects: 0, reconnects: 0, reloadActive: false },
    ...more,
  };
}

/** A clean 8-hour fixture where every single one of the nine rows holds. */
function healthyFixture() {
  const config = baseConfig(false);
  const samples: Sample[] = [];
  const drainStartAt = 8 * HOUR - 10 * MIN;
  for (let at = 0; at <= 8 * HOUR; at += 30_000) {
    const apiRooms: { name: string; people: number }[] = [];
    const expectedPeopleByRoom: Record<string, number> = {};
    if (at < drainStartAt) {
      apiRooms.push({ name: 'calm', people: 3 });
      expectedPeopleByRoom.calm = 3;
    }
    const isOffice = at >= HOUR && at <= HOUR + 12_000;
    const isOfficeReturned = at >= HOUR + 15_000 && at <= HOUR + 60_000;
    if (isOfficeReturned || isOffice) {
      apiRooms.push({ name: 'office-1', people: 15 });
      expectedPeopleByRoom['office-1'] = 15;
    }
    samples.push(makeSample(at, { apiRooms, expectedPeopleByRoom, expectedRooms: apiRooms.map((r) => r.name) }));
  }

  const acts: Act[] = [
    { t: T0, kind: 'start' },
    { t: T0 + HOUR, kind: 'office-start', room: 'office-1', people: 15 },
    { t: T0 + HOUR + 10_000, kind: 'office-cut', room: 'office-1', people: 15 },
    { t: T0 + HOUR + 22_000, kind: 'office-return', room: 'office-1', people: 15 },
    { t: T0 + HOUR + 65_000, kind: 'office-end', room: 'office-1', people: 0 },
    { t: T0 + 2 * HOUR, kind: 'office-start', room: 'office-2', people: 15 },
    { t: T0 + 2 * HOUR + 10_000, kind: 'office-cut', room: 'office-2', people: 15 },
    { t: T0 + 3 * HOUR, kind: 'rest-measure' },
    { t: T0 + 7 * HOUR, kind: 'rest-measure' },
    { t: T0 + drainStartAt, kind: 'calm-leave', room: 'calm', people: 0 },
    { t: T0 + drainStartAt, kind: 'drain-start' },
    { t: T0 + 8 * HOUR, kind: 'drain-end' },
    { t: T0 + 8 * HOUR, kind: 'end' },
  ];

  const calmMinutes: CalmMinute[] = [
    { start: T0 + 5 * MIN, end: T0 + 6 * MIN, overloadOn: false, reloading: false, frozenMs: 100, soundGoneMs: 20, disconnects: 0, reconnects: 0 },
    { start: T0 + 15 * MIN, end: T0 + 16 * MIN, overloadOn: true, reloading: false, frozenMs: 250, soundGoneMs: 80, disconnects: 0, reconnects: 0 },
  ];

  return { config, acts, samples, calmMinutes };
}

const rowOf = (report: SoakReport, name: string) => {
  const found = report.rows.find((r) => r.name === name);
  if (!found) throw new Error(`missing row ${name}`);
  return found;
};

describe('judgeSoak rows: holds, fails, can-not-tell', () => {
  test('all nine rows hold on a clean 8-hour fixture', () => {
    const report = judgeSoak(healthyFixture());
    expect(report.pass).toBe(true);
    expect(report.rows).toHaveLength(9);
    for (const row of report.rows) expect(row.outcome).toBe('holds');
    expect(formatReport(report).startsWith('PASS\n')).toBe(true);
  });

  test('Server: fails on panic or pid change, can-not-tell without samples', () => {
    const f = healthyFixture();
    f.samples[10]!.server.panicLines = 1;
    f.samples[10]!.server.firstPanicText = 'panicked at foo';
    expect(rowOf(judgeSoak(f), 'Server').outcome).toBe('fails');

    const g = healthyFixture();
    g.samples[20]!.server.pid = 999;
    expect(rowOf(judgeSoak(g), 'Server').outcome).toBe('fails');

    const h = healthyFixture();
    h.samples = [];
    expect(rowOf(judgeSoak(h), 'Server').outcome).toBe('can-not-tell');
  });

  test('Memory: fails on growth > 10%/10MB, can-not-tell in rehearsal', () => {
    const f = healthyFixture();
    const lastRest = f.samples.find((s) => s.t === T0 + 7 * HOUR)!;
    lastRest.server.workingSetBytes = 140 * MB;
    expect(rowOf(judgeSoak(f), 'Memory').outcome).toBe('fails');

    const reh = healthyFixture();
    reh.config = baseConfig(true);
    const rehRow = rowOf(judgeSoak(reh), 'Memory');
    expect(rehRow.outcome).toBe('can-not-tell');
    expect(rehRow.detail).toContain('too short to tell');
  });

  test('Open files, threads: fails when drift > 5, can-not-tell when unreadable', () => {
    const f = healthyFixture();
    f.samples.find((s) => s.t === T0 + 7 * HOUR)!.server.openFiles = 50;
    expect(rowOf(judgeSoak(f), 'Open files, threads').outcome).toBe('fails');

    const g = healthyFixture();
    g.samples.find((s) => s.t === T0 + 7 * HOUR)!.server.threads = null;
    expect(rowOf(judgeSoak(g), 'Open files, threads').outcome).toBe('can-not-tell');
  });

  test('Rooms: fails on stray or lingering room, can-not-tell without API', () => {
    const f = healthyFixture();
    f.samples[5]!.apiRooms!.push({ name: 'ghost-room', people: 0 });
    expect(rowOf(judgeSoak(f), 'Rooms').outcome).toBe('fails');

    const g = healthyFixture();
    const lingering = g.samples.find((s) => s.t === T0 + 2 * HOUR + 120_000)!;
    lingering.apiRooms!.push({ name: 'office-2', people: 0 });
    expect(rowOf(judgeSoak(g), 'Rooms').outcome).toBe('fails');

    const h = healthyFixture();
    for (const s of h.samples) s.apiRooms = null;
    expect(rowOf(judgeSoak(h), 'Rooms').outcome).toBe('can-not-tell');
  });

  test('People: fails on settled count mismatch, can-not-tell without settled checks', () => {
    const f = healthyFixture();
    const target = f.samples.find((s) => s.t === T0 + 4 * HOUR)!;
    target.apiRooms = [{ name: 'calm', people: 2 }];
    expect(rowOf(judgeSoak(f), 'People').outcome).toBe('fails');

    const g = healthyFixture();
    g.samples = [makeSample(0)];
    expect(rowOf(judgeSoak(g), 'People').outcome).toBe('can-not-tell');
  });

  test('Calm room, all the time: fails on reconnect outside reload, ignores reload, can-not-tell without data', () => {
    const f = healthyFixture();
    f.calmMinutes[0]!.reconnects = 1;
    expect(rowOf(judgeSoak(f), 'Calm room, all the time').outcome).toBe('fails');

    const ok = healthyFixture();
    ok.calmMinutes.push({
      start: T0 + 60 * MIN, end: T0 + 61 * MIN, overloadOn: false, reloading: true,
      frozenMs: 5000, soundGoneMs: 2000, disconnects: 1, reconnects: 1,
    });
    expect(rowOf(judgeSoak(ok), 'Calm room, all the time').outcome).toBe('holds');

    const empty = healthyFixture();
    empty.calmMinutes = [];
    expect(rowOf(judgeSoak(empty), 'Calm room, all the time').outcome).toBe('can-not-tell');
  });

  test('Calm room beside the overloaded one: fails over delta limit, can-not-tell without both sides', () => {
    const f = healthyFixture();
    f.calmMinutes[1]!.frozenMs = 900;
    expect(rowOf(judgeSoak(f), 'Calm room beside the overloaded one').outcome).toBe('fails');

    const g = healthyFixture();
    g.calmMinutes[1]!.soundGoneMs = 300;
    expect(rowOf(judgeSoak(g), 'Calm room beside the overloaded one').outcome).toBe('fails');

    const h = healthyFixture();
    h.calmMinutes = [h.calmMinutes[0]!];
    expect(rowOf(judgeSoak(h), 'Calm room beside the overloaded one').outcome).toBe('can-not-tell');
  });

  test('The office: fails when return misses or drain lingers, can-not-tell with no cuts', () => {
    const f = healthyFixture();
    for (const s of f.samples) {
      if (s.t >= T0 + HOUR + 22_000 && s.t <= T0 + HOUR + 62_000) {
        s.apiRooms = [{ name: 'calm', people: 3 }];
      }
    }
    expect(rowOf(judgeSoak(f), 'The office').outcome).toBe('fails');

    const g = healthyFixture();
    const still = g.samples.find((s) => s.t === T0 + 2 * HOUR + 120_000)!;
    still.apiRooms!.push({ name: 'office-2', people: 4 });
    expect(rowOf(judgeSoak(g), 'The office').outcome).toBe('fails');

    const h = healthyFixture();
    h.acts = h.acts.filter((a) => !a.kind.startsWith('office-'));
    expect(rowOf(judgeSoak(h), 'The office').outcome).toBe('can-not-tell');
  });

  test('The run: fails on stopReason or short run, can-not-tell on sample gap > 60 s', () => {
    const f = healthyFixture();
    f.acts.push({ t: T0 + 4 * HOUR, kind: 'stop-reason', detail: { reason: 'low disk' } });
    expect(rowOf(judgeSoak(f), 'The run').outcome).toBe('fails');

    const g = healthyFixture();
    g.samples = g.samples.slice(0, 50);
    g.acts = g.acts.filter((a) => a.t <= T0 + 25 * MIN);
    expect(rowOf(judgeSoak(g), 'The run').outcome).toBe('fails');

    const h = healthyFixture();
    h.samples = h.samples.filter((s) => !(s.t > T0 + 4 * HOUR && s.t < T0 + 4 * HOUR + 90_000));
    const report = judgeSoak(h);
    expect(report.gaps.length).toBe(1);
    expect(rowOf(report, 'The run').outcome).toBe('can-not-tell');
    expect(report.pass).toBe(false);
  });

  test('reportFolder reads a folder with a truncated trailing line', () => {
    const dir = mkdtempSync(join(tmpdir(), 'soak-report-'));
    try {
      const f = healthyFixture();
      writeFileSync(join(dir, 'config.json'), JSON.stringify(f.config));
      writeFileSync(join(dir, 'acts.ndjson'), f.acts.map((a) => JSON.stringify(a)).join('\n') + '\n');
      writeFileSync(join(dir, 'samples.ndjson'), f.samples.map((s) => JSON.stringify(s)).join('\n') + '\n{"t":broken');
      writeFileSync(join(dir, 'calm-minutes.ndjson'), f.calmMinutes.map((m) => JSON.stringify(m)).join('\n') + '\n');
      const { report, markdown } = reportFolder(dir);
      expect(report.pass).toBe(true);
      expect(markdown.startsWith('PASS\n')).toBe(true);
      expect(markdown).toContain('## Rests');
      expect(markdown).toContain('Memory per join');
      expect(markdown).toContain('## Empty drain');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Rooms fails when calm room lingers after drain starts', () => {
    const f = healthyFixture();
    const late = f.samples.find((s) => s.t === T0 + 8 * HOUR - 8 * MIN)!;
    late.apiRooms = [{ name: 'calm', people: 0 }];
    expect(rowOf(judgeSoak(f), 'Rooms').outcome).toBe('fails');
  });

  test('computes memory per join between first and last rest', () => {
    const f = healthyFixture();
    const lastRest = f.samples.find((s) => s.t === T0 + 7 * HOUR)!;
    lastRest.server.workingSetBytes = 104 * MB;
    const report = judgeSoak(f);
    expect(report.rests).toHaveLength(2);
    expect(report.memoryPerJoinBytes).toBeCloseTo((4 * MB) / 240, 1);
    expect(report.drain.start).not.toBeNull();
    expect(report.drain.end).not.toBeNull();
  });

  test('Calm room beside the overloaded one ignores voided minutes and returns can-not-tell over one third', () => {
    const f = healthyFixture();
    f.calmMinutes.push(
      { start: T0 + 20 * MIN, end: T0 + 21 * MIN, overloadOn: true, reloading: false, voided: true, voidReason: 'throttled', frozenMs: 5000, soundGoneMs: 2000, disconnects: 0, reconnects: 0 },
    );
    expect(rowOf(judgeSoak(f), 'Calm room beside the overloaded one').outcome).toBe('holds');

    f.calmMinutes.push(
      { start: T0 + 22 * MIN, end: T0 + 23 * MIN, overloadOn: false, reloading: false, voided: true, voidReason: 'throttled', frozenMs: 5000, soundGoneMs: 2000, disconnects: 0, reconnects: 0 },
    );
    const row = rowOf(judgeSoak(f), 'Calm room beside the overloaded one');
    expect(row.outcome).toBe('can-not-tell');
    expect(row.detail).toContain('voided');
  });
});
