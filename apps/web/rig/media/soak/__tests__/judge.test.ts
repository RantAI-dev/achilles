import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { judgeSoak } from '../judge.ts';
import { buildConfig, buildPlan, minuteContext } from '../plan.ts';
import { formatReport, reportFolder } from '../report.ts';
import type { Act, CalmMinute, CalmWayMetric, Sample, SoakConfig, SoakReport } from '../types.ts';

const sixGoodWays = (): CalmWayMetric[] =>
  [
    ['ana', 'ben'], ['ana', 'cleo'], ['ben', 'ana'], ['ben', 'cleo'], ['cleo', 'ana'], ['cleo', 'ben'],
  ].map(([viewer, from]) => ({
    viewer: viewer!,
    from: from!,
    frozenMs: 100,
    picturesPerSecond: 14,
    soundGoneMs: 20,
    soundReason: null,
  }));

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

/** A realistic 8-hour fixture: every minute, rest, reload, and planned office is present. */
function healthyFixture() {
  const config = baseConfig(false);
  const plan = buildPlan(config);
  const samples: Sample[] = [];
  const drainStartAt = config.durationMs - config.drainMs;
  for (let at = 0; at <= config.durationMs; at += 30_000) {
    const apiRooms: { name: string; people: number }[] = [];
    const expectedPeopleByRoom: Record<string, number> = {};
    if (at < drainStartAt) {
      apiRooms.push({ name: 'calm', people: 3 });
      expectedPeopleByRoom.calm = 3;
    }
    for (const o of plan.offices) {
      if (o.returns) {
        if (at >= o.joinMs && at <= o.endMs) {
          apiRooms.push({ name: o.room, people: o.size });
          expectedPeopleByRoom[o.room] = o.size;
        }
      } else if (at >= o.joinMs && at < o.cutMs) {
        apiRooms.push({ name: o.room, people: o.size });
        expectedPeopleByRoom[o.room] = o.size;
      }
    }
    samples.push(makeSample(at, { apiRooms, expectedPeopleByRoom, expectedRooms: apiRooms.map((r) => r.name) }));
  }

  const acts: Act[] = [{ t: T0, kind: 'start' }];
  for (const sp of plan.overloads) {
    acts.push(
      { t: T0 + sp.start, kind: 'overload-start', room: 'overload', people: 7 },
      { t: T0 + sp.end, kind: 'overload-stop', room: 'overload', people: 0, detail: { droppedUp: 500, droppedDown: 50 } },
    );
  }
  for (const o of plan.offices) {
    acts.push({ t: T0 + o.joinMs, kind: 'office-start', room: o.room, people: o.size });
    acts.push({ t: T0 + o.cutMs, kind: 'office-cut', room: o.room, people: o.size });
    if (o.returns) {
      acts.push({ t: T0 + o.cutMs + o.returnAfterMs, kind: 'office-return', room: o.room, people: o.size });
      acts.push({ t: T0 + o.endMs, kind: 'office-end', room: o.room, people: 0 });
    }
  }
  for (const r of plan.rests) acts.push({ t: T0 + r.end - 5000, kind: 'rest-measure' });
  acts.push(
    { t: T0 + drainStartAt, kind: 'calm-leave', room: 'calm', people: 0 },
    { t: T0 + drainStartAt, kind: 'drain-start' },
    { t: T0 + config.durationMs, kind: 'drain-end' },
    { t: T0 + config.durationMs, kind: 'end' },
  );
  acts.sort((a, b) => a.t - b.t);

  const calmMinutes: CalmMinute[] = [];
  const slotCount = Math.floor(drainStartAt / MIN);
  for (let i = 0; i < slotCount; i++) {
    const relStart = i * MIN;
    const relEnd = relStart + MIN;
    const ctx = minuteContext(plan, relStart, relEnd);
    const on = ctx.overloadState === 'on';
    calmMinutes.push({
      start: T0 + relStart,
      end: T0 + relEnd,
      overloadOn: on,
      overloadState: ctx.overloadState,
      resting: ctx.resting,
      reloading: ctx.reloading,
      browserThrottledShare: 0,
      frozenMs: on ? 250 : 100,
      soundGoneMs: on ? 80 : 20,
      ways: sixGoodWays().map((w) => ({ ...w, frozenMs: on ? 250 : 100, soundGoneMs: on ? 80 : 20 })),
      disconnects: 0,
      reconnects: 0,
    });
  }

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

    // nulls mid-run for 1 h -> can-not-tell naming from and length.
    const p5 = healthyFixture();
    for (const s of p5.samples) {
      if (s.t > T0 + 4 * HOUR && s.t < T0 + 5 * HOUR) {
        s.server.pid = null; s.server.running = null; s.server.restarts = null;
      }
    }
    const r5 = rowOf(judgeSoak(p5), 'Server');
    expect(r5.outcome).toBe('can-not-tell');
    expect(r5.detail).toContain('server unmeasured');

    // running null everywhere -> can-not-tell.
    const p6 = healthyFixture();
    for (const s of p6.samples) s.server.running = null;
    expect(rowOf(judgeSoak(p6), 'Server').outcome).toBe('can-not-tell');

    // nulls from hour 7 to end -> can-not-tell.
    const p15 = healthyFixture();
    for (const s of p15.samples) {
      if (s.t >= T0 + 7 * HOUR) {
        s.server.pid = null; s.server.running = null; s.server.restarts = null;
      }
    }
    expect(rowOf(judgeSoak(p15), 'Server').outcome).toBe('can-not-tell');
  });

  test('Memory: fails on rise > 10%/10MB, ignores fall, can-not-tell in rehearsal or missing rest', () => {
    const f = healthyFixture();
    const lastPlanned = buildPlan(f.config).rests.at(-1)!;
    const lastRest = f.samples.find((s) => Math.abs(s.t - (T0 + lastPlanned.end - 5000)) <= 20_000)!;
    lastRest.server.workingSetBytes = 140 * MB;
    expect(rowOf(judgeSoak(f), 'Memory').outcome).toBe('fails');

    const fall = healthyFixture();
    const fallRest = fall.samples.find((s) => Math.abs(s.t - (T0 + lastPlanned.end - 5000)) <= 20_000)!;
    fallRest.server.workingSetBytes = 60 * MB;
    expect(rowOf(judgeSoak(fall), 'Memory').outcome).toBe('holds');

    const missingRest = healthyFixture();
    missingRest.acts = missingRest.acts.filter((a) => a.kind !== 'rest-measure').slice(0);
    missingRest.acts.push({ t: T0 + 2 * HOUR, kind: 'rest-measure' }, { t: T0 + 3 * HOUR, kind: 'rest-measure' });
    expect(rowOf(judgeSoak(missingRest), 'Memory').outcome).toBe('can-not-tell');

    const reh = healthyFixture();
    reh.config = baseConfig(true);
    const rehReport = judgeSoak(reh);
    const rehRow = rowOf(rehReport, 'Memory');
    expect(rehRow.outcome).toBe('can-not-tell');
    expect(rehRow.detail).toContain('too short to tell');
    expect(rehReport.headline).toBe('REHEARSAL, all rows that can be told hold');
    expect(rehReport.exitCode).toBe(0);
  });

  test('Open files, threads: fails when drift > 5, can-not-tell when unreadable', () => {
    const f = healthyFixture();
    const lastPlanned = buildPlan(f.config).rests.at(-1)!;
    f.samples.find((s) => Math.abs(s.t - (T0 + lastPlanned.end - 5000)) <= 20_000)!.server.openFiles = 50;
    expect(rowOf(judgeSoak(f), 'Open files, threads').outcome).toBe('fails');

    const g = healthyFixture();
    for (const s of g.samples) {
      if (s.t >= T0 + lastPlanned.end - 30_000 && s.t <= T0 + lastPlanned.end) s.server.threads = null;
    }
    expect(rowOf(judgeSoak(g), 'Open files, threads').outcome).toBe('can-not-tell');

    // intermediate rests missing openFiles -> can-not-tell (must have all planned rests).
    const p4 = healthyFixture();
    const afterHr = buildPlan(p4.config).rests.filter((r) => T0 + r.end - 5000 >= T0 + HOUR);
    for (const r of afterHr.slice(1, -1)) {
      for (const s of p4.samples) {
        if (s.t >= T0 + r.end - 30_000 && s.t <= T0 + r.end) s.server.openFiles = null;
      }
    }
    expect(rowOf(judgeSoak(p4), 'Open files, threads').outcome).toBe('can-not-tell');

    // two consecutive rests above +5 fails; a single spike holds and names the spike.
    const two = healthyFixture();
    for (const r of afterHr.slice(2, 4)) {
      const s = two.samples.find((x) => Math.abs(x.t - (T0 + r.end - 5000)) <= 20_000)!;
      s.server.openFiles = 60;
    }
    expect(rowOf(judgeSoak(two), 'Open files, threads').outcome).toBe('fails');

    const one = healthyFixture();
    one.samples.find((x) => Math.abs(x.t - (T0 + afterHr[2]!.end - 5000)) <= 20_000)!.server.openFiles = 60;
    const oneRow = rowOf(judgeSoak(one), 'Open files, threads');
    expect(oneRow.outcome).toBe('holds');
    expect(oneRow.detail).toContain('spike(s):');
  });

  test('Rooms: fails on stray or lingering room, can-not-tell without API', () => {
    const f = healthyFixture();
    f.samples[5]!.apiRooms!.push({ name: 'ghost-room', people: 0 });
    expect(rowOf(judgeSoak(f), 'Rooms').outcome).toBe('fails');

    const g = healthyFixture();
    const o2 = buildPlan(g.config).offices[1]!;
    const lingering = g.samples.find((s) => s.t >= T0 + o2.cutMs + 100_000)!;
    lingering.apiRooms!.push({ name: o2.room, people: 0 });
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
    const rel = buildPlan(ok.config).reloads[0]!;
    const rm = ok.calmMinutes.find((m) => m.start <= T0 + rel.startMs && m.end > T0 + rel.startMs)!;
    rm.reloading = true; rm.disconnects = 1; rm.reconnects = 1;
    expect(rowOf(judgeSoak(ok), 'Calm room, all the time').outcome).toBe('holds');

    const empty = healthyFixture();
    empty.calmMinutes = [];
    expect(rowOf(judgeSoak(empty), 'Calm room, all the time').outcome).toBe('can-not-tell');

    // only 2 calm minutes in 8h -> both calm rows can-not-tell.
    const p0 = healthyFixture();
    p0.calmMinutes = p0.calmMinutes.slice(0, 2);
    expect(rowOf(judgeSoak(p0), 'Calm room, all the time').outcome).toBe('can-not-tell');
    expect(rowOf(judgeSoak(p0), 'Calm room beside the overloaded one').outcome).toBe('can-not-tell');

    // Missing ways / null metrics (probe2) -> not measured -> can-not-tell.
    const p2 = healthyFixture();
    p2.calmMinutes = p2.calmMinutes.map((m) => ({ ...m, ways: undefined, frozenMs: 100, soundGoneMs: 20 }));
    expect(rowOf(judgeSoak(p2), 'Calm room, all the time').outcome).toBe('can-not-tell');
    expect(rowOf(judgeSoak(p2), 'Calm room beside the overloaded one').outcome).toBe('can-not-tell');

    // Hole of 4 consecutive unmeasured minutes (> 3) -> can-not-tell even above 90%.
    const hole = healthyFixture();
    hole.calmMinutes = hole.calmMinutes.filter((m, i) => !(i >= 10 && i <= 13 && m.start >= T0));
    expect(rowOf(judgeSoak(hole), 'Calm room, all the time').outcome).toBe('can-not-tell');
  });

  test('Calm room beside the overloaded one: fails over delta limit, can-not-tell without both sides', () => {
    const f = healthyFixture();
    for (const m of f.calmMinutes) if (m.overloadState === 'on') m.frozenMs = 900;
    expect(rowOf(judgeSoak(f), 'Calm room beside the overloaded one').outcome).toBe('fails');

    const g = healthyFixture();
    for (const m of g.calmMinutes) if (m.overloadState === 'on') m.soundGoneMs = 300;
    expect(rowOf(judgeSoak(g), 'Calm room beside the overloaded one').outcome).toBe('fails');

    const h = healthyFixture();
    h.calmMinutes = h.calmMinutes.filter((m) => m.overloadState !== 'on');
    expect(rowOf(judgeSoak(h), 'Calm room beside the overloaded one').outcome).toBe('can-not-tell');
  });

  test('The office: fails when return misses or drain lingers, can-not-tell with no cuts', () => {
    const f = healthyFixture();
    const o1 = buildPlan(f.config).offices[0]!;
    for (const s of f.samples) {
      if (s.t >= T0 + o1.cutMs + o1.returnAfterMs && s.t <= T0 + o1.endMs) {
        s.apiRooms = s.apiRooms!.filter((r) => r.name !== o1.room);
      }
    }
    expect(rowOf(judgeSoak(f), 'The office').outcome).toBe('fails');

    const g = healthyFixture();
    const o2 = buildPlan(g.config).offices[1]!;
    const still = g.samples.find((s) => s.t >= T0 + o2.cutMs + 100_000)!;
    still.apiRooms!.push({ name: o2.room, people: 4 });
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

  test('reportFolder reports a truncated trailing line and turns mid-file torn acts can-not-tell', () => {
    const dir = mkdtempSync(join(tmpdir(), 'soak-report-'));
    try {
      const f = healthyFixture();
      writeFileSync(join(dir, 'config.json'), JSON.stringify(f.config));
      writeFileSync(join(dir, 'acts.ndjson'), f.acts.map((a) => JSON.stringify(a)).join('\n') + '\n');
      writeFileSync(join(dir, 'samples.ndjson'), f.samples.map((s) => JSON.stringify(s)).join('\n') + '\n{"t":broken');
      writeFileSync(join(dir, 'calm-minutes.ndjson'), f.calmMinutes.map((m) => JSON.stringify(m)).join('\n') + '\n');
      const { report, markdown } = reportFolder(dir);
      expect(report.pass).toBe(true);
      expect(markdown).toContain('## Unreadable lines');
      expect(markdown).toContain('samples.ndjson: 1 unreadable line(s) (only the last line)');
      expect(rowOf(report, 'Server').outcome).toBe('holds');

      // One truncated trailing line in calm-minutes.ndjson also leaves rows holding.
      writeFileSync(join(dir, 'samples.ndjson'), f.samples.map((s) => JSON.stringify(s)).join('\n') + '\n');
      writeFileSync(join(dir, 'calm-minutes.ndjson'), f.calmMinutes.map((m) => JSON.stringify(m)).join('\n') + '\n{"start":broken');
      const calmTail = reportFolder(dir);
      expect(calmTail.markdown).toContain('calm-minutes.ndjson: 1 unreadable line(s) (only the last line)');
      expect(rowOf(calmTail.report, 'Calm room, all the time').outcome).toBe('holds');

      // A sample with finite t but missing server/calm counts as unreadable instead of throwing.
      const sampleLines = f.samples.map((s) => JSON.stringify(s));
      sampleLines[3] = JSON.stringify({ t: T0 + 90_000 });
      writeFileSync(join(dir, 'calm-minutes.ndjson'), f.calmMinutes.map((m) => JSON.stringify(m)).join('\n') + '\n');
      writeFileSync(join(dir, 'samples.ndjson'), sampleLines.join('\n') + '\n');
      const badShape = reportFolder(dir);
      expect(badShape.markdown).toContain('samples.ndjson: 1 unreadable line(s)');
      expect(rowOf(badShape.report, 'Server').outcome).toBe('can-not-tell');

      // Mid-file torn line (and wrong-shape JSON) in acts.ndjson turns Rooms/People/Office/calm can-not-tell.
      const actLines = f.acts.map((a) => JSON.stringify(a));
      actLines[2] = '{"notATimestamp":1}';
      writeFileSync(join(dir, 'samples.ndjson'), f.samples.map((s) => JSON.stringify(s)).join('\n') + '\n');
      writeFileSync(join(dir, 'acts.ndjson'), actLines.join('\n') + '\n');
      const torn = reportFolder(dir).report;
      expect(rowOf(torn, 'Rooms').outcome).toBe('can-not-tell');
      expect(rowOf(torn, 'People').outcome).toBe('can-not-tell');
      expect(rowOf(torn, 'The office').outcome).toBe('can-not-tell');
      expect(rowOf(torn, 'Calm room, all the time').outcome).toBe('can-not-tell');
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
    const rests = buildPlan(f.config).rests;
    const first = f.samples.find((s) => Math.abs(s.t - (T0 + rests[0]!.end - 5000)) <= 20_000)!;
    const last = f.samples.find((s) => Math.abs(s.t - (T0 + rests.at(-1)!.end - 5000)) <= 20_000)!;
    last.server.workingSetBytes = 104 * MB;
    const report = judgeSoak(f);
    expect(report.rests.length).toBe(rests.length);
    expect(report.memoryPerJoinBytes).toBeCloseTo((4 * MB) / (last.joinsSinceStart - first.joinsSinceStart), 1);
    expect(report.drain.start).not.toBeNull();
    expect(report.drain.end).not.toBeNull();
  });

  test('overload is excluded from People, checked in Rooms after overload-stop, and drops checked per period', () => {
    const f = healthyFixture();
    f.acts = f.acts.filter((a) => a.kind !== 'overload-start' && a.kind !== 'overload-stop');
    const first = buildPlan(f.config).overloads[0]!;
    f.acts.push(
      { t: T0 + first.start, kind: 'overload-start', room: 'overload', people: 7 },
      { t: T0 + first.end, kind: 'overload-stop', room: 'overload', people: 0, detail: { droppedUp: 0, droppedDown: 0 } },
    );
    const mismatch = f.samples.find((s) => s.t === T0 + first.start + 5 * MIN)!;
    mismatch.expectedPeopleByRoom.overload = 7;
    mismatch.apiRooms!.push({ name: 'overload', people: 5 });
    const r = judgeSoak(f);
    expect(rowOf(r, 'People').outcome).toBe('holds');
    expect(rowOf(r, 'Calm room beside the overloaded one').outcome).toBe('can-not-tell');

    // Unknown drops in one planned period exclude that period's minutes and report excludedOverload.
    const u = healthyFixture();
    const uStop = u.acts.find((a) => a.kind === 'overload-stop' && a.t === T0 + first.end)!;
    uStop.detail = { droppedUp: null, droppedDown: null };
    const uRow = rowOf(judgeSoak(u), 'Calm room beside the overloaded one');
    expect(uRow.outcome).toBe('holds');
    expect(uRow.detail).toContain('excludedOverload=');

    const linger = f.samples.find((s) => s.t === T0 + first.end + 2 * MIN)!;
    linger.apiRooms!.push({ name: 'overload', people: 0 });
    expect(rowOf(judgeSoak(f), 'Rooms').outcome).toBe('fails');
  });

  test('overload row returns can-not-tell when acts are missing, starts drift > 30 s, or either drop direction is unknown', () => {
    const noActs = healthyFixture();
    noActs.acts = noActs.acts.filter((a) => a.kind !== 'overload-start' && a.kind !== 'overload-stop');
    expect(rowOf(judgeSoak(noActs), 'Calm room beside the overloaded one').outcome).toBe('can-not-tell');

    const noDown = healthyFixture();
    for (const a of noDown.acts) {
      if (a.kind === 'overload-stop') a.detail = { droppedUp: 500, droppedDown: null };
    }
    expect(rowOf(judgeSoak(noDown), 'Calm room beside the overloaded one').outcome).toBe('can-not-tell');

    const noUp = healthyFixture();
    for (const a of noUp.acts) {
      if (a.kind === 'overload-stop') a.detail = { droppedUp: null, droppedDown: 50 };
    }
    expect(rowOf(judgeSoak(noUp), 'Calm room beside the overloaded one').outcome).toBe('can-not-tell');

    const drifted = healthyFixture();
    for (const a of drifted.acts) {
      if (a.kind === 'overload-start') a.t += 45_000;
    }
    expect(rowOf(judgeSoak(drifted), 'Calm room beside the overloaded one').outcome).toBe('can-not-tell');
  });

  test('API silent > 60 s turns room-list rows can-not-tell', () => {
    const f = healthyFixture();
    for (const s of f.samples) {
      if (s.t > T0 + 4 * HOUR && s.t < T0 + 4 * HOUR + 90_000) s.apiRooms = null;
    }
    const r = judgeSoak(f);
    expect(r.apiGaps.length).toBe(1);
    expect(rowOf(r, 'Rooms').outcome).toBe('can-not-tell');
    expect(rowOf(r, 'People').outcome).toBe('can-not-tell');
    expect(rowOf(r, 'The office').outcome).toBe('can-not-tell');
    expect(rowOf(r, 'Rooms').detail).toContain('API silent');
  });

  test('The office skips one faulted or failed-start office, rejects two skipped, and requires both kinds', () => {
    const one = healthyFixture();
    const o1 = buildPlan(one.config).offices[0]!;
    one.acts.push({ t: T0 + o1.cutMs + 5000, kind: 'rig-fault', room: o1.room, detail: { reason: 'connect failed' } });
    const row1 = rowOf(judgeSoak(one), 'The office');
    expect(row1.outcome).toBe('holds');
    expect(row1.detail).toContain(`skipped=1 (${o1.room})`);

    const two = healthyFixture();
    const o2 = buildPlan(two.config).offices[1]!;
    two.acts.push(
      { t: T0 + o1.cutMs + 5000, kind: 'rig-fault', room: o1.room, detail: { reason: 'connect failed' } },
      { t: T0 + o2.joinMs, kind: 'office-failed', room: 'office-extra', people: 0 },
    );
    expect(rowOf(judgeSoak(two), 'The office').outcome).toBe('can-not-tell');

    const onlyReturned = healthyFixture();
    onlyReturned.acts = onlyReturned.acts.filter((a) => !['office-2', 'office-4', 'office-6'].includes(a.room ?? ''));
    expect(rowOf(judgeSoak(onlyReturned), 'The office').outcome).toBe('can-not-tell');
  });

  test('dead calm way fails Calm room, unmeasured ways > 10% gives can-not-tell, post-leave ignored', () => {
    const f = healthyFixture();
    f.calmMinutes[0]!.ways![0]!.picturesPerSecond = 0;
    f.calmMinutes[0]!.ways![0]!.frozenMs = null;
    expect(rowOf(judgeSoak(f), 'Calm room, all the time').outcome).toBe('fails');

    const u = healthyFixture();
    for (let i = 0; i < u.calmMinutes.length; i += 5) {
      u.calmMinutes[i]!.ways![0]!.soundGoneMs = null;
      u.calmMinutes[i]!.ways![0]!.soundReason = 'no-melody';
    }
    expect(rowOf(judgeSoak(u), 'Calm room, all the time').outcome).toBe('can-not-tell');

    const afterLeave = healthyFixture();
    afterLeave.calmMinutes.push({
      start: T0 + 8 * HOUR - 5 * MIN, end: T0 + 8 * HOUR - 4 * MIN,
      overloadOn: false, reloading: false, frozenMs: null, soundGoneMs: null, disconnects: 3, reconnects: 0,
    });
    expect(rowOf(judgeSoak(afterLeave), 'Calm room, all the time').outcome).toBe('holds');
  });

  test('mixed and resting calm minutes are excluded from overload comparison', () => {
    const f = healthyFixture();
    f.calmMinutes.push(
      { start: T0 + 30 * MIN, end: T0 + 31 * MIN, overloadOn: true, overloadState: 'mixed', reloading: false, frozenMs: 9000, soundGoneMs: 9000, ways: sixGoodWays(), disconnects: 0, reconnects: 0 },
      { start: T0 + 31 * MIN, end: T0 + 32 * MIN, overloadOn: true, overloadState: 'on', resting: true, reloading: false, frozenMs: 9000, soundGoneMs: 9000, ways: sixGoodWays(), disconnects: 0, reconnects: 0 },
    );
    expect(rowOf(judgeSoak(f), 'Calm room beside the overloaded one').outcome).toBe('holds');
  });

  test('People grants 90 s settle after kill or cut, and office checks final count before end', () => {
    const f = healthyFixture();
    f.acts.push({ t: T0 + 4 * HOUR, kind: 'churn-kill', room: 'churn-1', people: 0 });
    f.samples.find((s) => s.t === T0 + 4 * HOUR + 60_000)!.apiRooms!.push({ name: 'churn-1', people: 1 });
    expect(rowOf(judgeSoak(f), 'People').outcome).toBe('holds');

    const failAct = healthyFixture();
    failAct.acts.push({ t: T0 + 4 * HOUR, kind: 'churn-failed', room: 'churn-f', people: 0 });
    failAct.samples.find((s) => s.t === T0 + 4 * HOUR + 60_000)!.apiRooms!.push({ name: 'churn-f', people: 0 });
    expect(rowOf(judgeSoak(failAct), 'Rooms').outcome).toBe('holds');
    expect(rowOf(judgeSoak(failAct), 'People').outcome).toBe('holds');
    failAct.samples.find((s) => s.t === T0 + 4 * HOUR + 120_000)!.apiRooms!.push({ name: 'churn-f', people: 0 });
    expect(rowOf(judgeSoak(failAct), 'Rooms').outcome).toBe('fails');

    const g = healthyFixture();
    const o1 = buildPlan(g.config).offices[0]!;
    const beforeEnd = [...g.samples].reverse().find((s) => s.t >= T0 + o1.cutMs + o1.returnAfterMs && s.t <= T0 + o1.endMs)!;
    beforeEnd.apiRooms = beforeEnd.apiRooms!.map((r) => (r.name === o1.room ? { ...r, people: 14 } : r));
    expect(rowOf(judgeSoak(g), 'The office').outcome).toBe('fails');
  });

  test('rehearsal fail headline and interrupt exit code 130', () => {
    const f = healthyFixture();
    f.config = baseConfig(true);
    f.samples[10]!.server.panicLines = 1;
    const r = judgeSoak(f);
    expect(r.headline).toBe('REHEARSAL, FAIL');
    expect(r.exitCode).toBe(1);

    const stop = healthyFixture();
    stop.acts.push({ t: T0 + HOUR, kind: 'stop-reason', detail: { reason: 'interrupted' } });
    expect(judgeSoak(stop).exitCode).toBe(130);
  });

  test('Calm room beside the overloaded one ignores voided minutes and returns can-not-tell over one third', () => {
    const f = healthyFixture();
    f.calmMinutes[0]!.voided = true;
    f.calmMinutes[0]!.voidReason = 'throttled';
    expect(rowOf(judgeSoak(f), 'Calm room beside the overloaded one').outcome).toBe('holds');

    for (let i = 0; i < f.calmMinutes.length; i += 2) {
      f.calmMinutes[i]!.voided = true;
      f.calmMinutes[i]!.voidReason = 'throttled';
    }
    const row = rowOf(judgeSoak(f), 'Calm room beside the overloaded one');
    expect(row.outcome).toBe('can-not-tell');
    expect(row.detail).toContain('voided');
  });

  test('clock-step act voids only the calm minutes it touches', () => {
    const f = healthyFixture();
    f.acts.push({
      t: T0 + 2 * HOUR,
      kind: 'clock-step',
      detail: { deltaMs: -600_000, from: T0 + 2 * HOUR - 5000, to: T0 + 2 * HOUR + 5000 },
    });
    const report = judgeSoak(f);
    expect(rowOf(report, 'Server').outcome).toBe('holds');
    expect(rowOf(report, 'The run').outcome).toBe('holds');
    expect(rowOf(report, 'Calm room, all the time').outcome).toBe('holds');
    expect(rowOf(report, 'Calm room, all the time').detail).toContain('measured');

    // A 5-minute clock-step span away from a reload voids > 3 consecutive minutes -> can-not-tell.
    const wide = healthyFixture();
    wide.acts.push({
      t: T0 + 2 * HOUR + 15 * MIN,
      kind: 'clock-step',
      detail: { deltaMs: -600_000, from: T0 + 2 * HOUR + 15 * MIN, to: T0 + 2 * HOUR + 20 * MIN },
    });
    expect(rowOf(judgeSoak(wide), 'Calm room, all the time').outcome).toBe('can-not-tell');
  });

  test('negative and non-finite readings are treated as null', () => {
    const restWindowsOf = (f: ReturnType<typeof healthyFixture>) =>
      buildPlan(f.config).rests.map((r) => {
        const mark = T0 + r.end - 5000;
        return f.samples.filter((s) => s.t >= mark - 25_000 && s.t <= T0 + r.end);
      });

    const p1 = healthyFixture();
    for (const w of restWindowsOf(p1)) for (const s of w) s.server.workingSetBytes = Number.NaN;
    expect(rowOf(judgeSoak(p1), 'Memory').outcome).toBe('can-not-tell');

    const p2 = healthyFixture();
    for (const w of restWindowsOf(p2)) for (const s of w) s.server.workingSetBytes = -50 * MB;
    expect(rowOf(judgeSoak(p2), 'Memory').outcome).toBe('can-not-tell');

    const p3 = healthyFixture();
    const rs = restWindowsOf(p3);
    for (const s of rs[0]!) s.server.openFiles = Number.NaN;
    for (const s of rs.at(-1)!) s.server.openFiles = Number.NaN;
    expect(rowOf(judgeSoak(p3), 'Open files, threads').outcome).toBe('can-not-tell');

    const badDrops = healthyFixture();
    for (const a of badDrops.acts) {
      if (a.kind === 'overload-stop') a.detail = { droppedUp: -5, droppedDown: Number.NaN };
    }
    expect(rowOf(judgeSoak(badDrops), 'Calm room beside the overloaded one').outcome).toBe('can-not-tell');
  });

  test('apiFrom/apiTo prevent straddling samples from failing Rooms, People, or Office', () => {
    // Rooms: sample straddles next overload-start (apiTo >= closedUntil).
    const r = healthyFixture();
    r.acts = r.acts.filter((a) => a.kind !== 'overload-start' && a.kind !== 'overload-stop');
    r.acts.push(
      { t: T0 + 10 * MIN, kind: 'overload-start', room: 'overload', people: 7 },
      { t: T0 + 12 * MIN, kind: 'overload-stop', room: 'overload', people: 0 },
      { t: T0 + 14 * MIN, kind: 'overload-start', room: 'overload', people: 7 },
    );
    const straddle = r.samples.find((s) => s.t === T0 + 13 * MIN + 30_000)!;
    straddle.apiFrom = T0 + 13 * MIN + 58_000;
    straddle.apiTo = T0 + 14 * MIN + 2000;
    straddle.apiRooms!.push({ name: 'overload', people: 1 });
    expect(rowOf(judgeSoak(r), 'Rooms').outcome).toBe('holds');

    // People: act happens between apiFrom and apiTo, so room is not settled.
    const p = healthyFixture();
    p.acts.push({ t: T0 + 4 * HOUR + 1000, kind: 'churn-leave', room: 'churn-x', people: 0 });
    const mid = p.samples.find((s) => s.t === T0 + 4 * HOUR)!;
    mid.apiFrom = T0 + 4 * HOUR - 1000;
    mid.apiTo = T0 + 4 * HOUR + 3000;
    mid.apiRooms!.push({ name: 'churn-x', people: 2 });
    mid.expectedPeopleByRoom['churn-x'] = 0;
    expect(rowOf(judgeSoak(p), 'People').outcome).toBe('holds');

    // Office: last sample straddles office-end (apiTo > office-end), so earlier full sample is used.
    const o = healthyFixture();
    const o1 = buildPlan(o.config).offices[0]!;
    o.samples.push(makeSample(o1.cutMs + o1.returnAfterMs + 10_000, {
      apiRooms: [{ name: 'calm', people: 3 }, { name: o1.room, people: o1.size }],
      expectedPeopleByRoom: { calm: 3, [o1.room]: o1.size },
    }));
    o.samples.sort((a, b) => a.t - b.t);
    const lateOffice = [...o.samples].reverse().find((s) => s.t <= T0 + o1.endMs)!;
    lateOffice.apiFrom = T0 + o1.endMs - 1000;
    lateOffice.apiTo = T0 + o1.endMs + 2000;
    lateOffice.apiRooms = lateOffice.apiRooms!.map((r) => (r.name === o1.room ? { ...r, people: 10 } : r));
    expect(rowOf(judgeSoak(o), 'The office').outcome).toBe('holds');
  });

  test('Rooms and People skip isolated rig faults within 5% and fail can-not-tell over 5%', () => {
    const f = healthyFixture();
    for (let i = 1; i <= 25; i++) {
      f.acts.push(
        { t: T0 + (3 * HOUR) + i * 2 * MIN, kind: 'churn-start', room: `c-${i}`, people: 2 },
        { t: T0 + (3 * HOUR) + i * 2 * MIN + 10_000, kind: 'churn-leave', room: `c-${i}`, people: 0 },
      );
    }
    f.acts.push({ t: T0 + 3 * HOUR + 2 * MIN + 15_000, kind: 'rig-fault', room: 'c-1', detail: { reason: 'boom' } });
    const ok = judgeSoak(f);
    expect(rowOf(ok, 'Rooms').outcome).toBe('holds');
    expect(rowOf(ok, 'Rooms').detail).toContain('skipped=1');
    expect(rowOf(ok, 'People').outcome).toBe('holds');
    expect(rowOf(ok, 'People').detail).toContain('skipped=');

    // Fault window over 5% gives can-not-tell, unless a stray room fails first.
    const many = healthyFixture();
    for (const [idx, room] of ['c-a', 'c-b'].entries()) {
      const base = T0 + 3 * HOUR + idx * 3 * MIN;
      many.acts.push(
        { t: base, kind: 'churn-start', room, people: 2 },
        { t: base + 10_000, kind: 'churn-leave', room, people: 0 },
        { t: base + 15_000, kind: 'rig-fault', room, detail: { reason: 'boom' } },
      );
    }
    expect(rowOf(judgeSoak(many), 'Rooms').outcome).toBe('can-not-tell');
    many.samples[5]!.apiRooms!.push({ name: 'stray-room', people: 0 });
    expect(rowOf(judgeSoak(many), 'Rooms').outcome).toBe('fails');
  });

  test('rooms that ended do not hide how many checks of a room with people were skipped', () => {
    const f = healthyFixture();
    for (const s of f.samples) for (let i = 0; i < 50; i++) s.expectedPeopleByRoom[`ended-${i}`] = 0;
    const last = f.samples.at(-1)!.t;
    for (let t = T0; t < T0 + (last - T0) / 5; t += MIN) f.acts.push({ t, kind: 'rig-fault', room: 'calm', detail: { reason: 'boom' } });
    expect(rowOf(judgeSoak(f), 'People').outcome).toBe('can-not-tell');
  });

  test('failed overload excludes its minutes until the next overload-start', () => {
    const f = healthyFixture();
    const first = buildPlan(f.config).overloads[0]!;
    f.acts.push({ t: T0 + first.start + 2 * MIN, kind: 'rig-fault', room: 'overload', detail: { reason: 'exited' } });
    const badMin = f.calmMinutes.find((m) => m.start >= T0 + first.start + 3 * MIN && m.end <= T0 + first.end)!;
    badMin.frozenMs = 9000;
    badMin.soundGoneMs = 9000;
    const row = rowOf(judgeSoak(f), 'Calm room beside the overloaded one');
    expect(row.outcome).toBe('holds');
    expect(row.detail).toContain('excludedOverload=');
  });

  test('report lists early lk exits with count, max 20 lines, and overflow count', () => {
    const f = healthyFixture();
    for (let i = 1; i <= 25; i++) {
      f.acts.push({
        t: T0 + i * MIN,
        kind: 'rig-fault',
        room: `churn-${i}`,
        detail: { reason: `container churn-${i} exited unexpectedly: boom ${i}`, lkExit: true, part: `churn-${i}`, lastLog: `boom ${i}` },
      });
    }
    const report = judgeSoak(f);
    expect(report.lkExits?.length).toBe(25);
    const md = formatReport(report);
    expect(md).toContain('## Early lk exits (25)');
    expect(md).toContain('churn-20 (churn-20): boom 20');
    expect(md).not.toContain('churn-21 (churn-21): boom 21');
    expect(md).toContain('and 5 more');
  });

  test('calm minutes follow actual reload spans, including spilled and open reloads', () => {
    const spilled = healthyFixture();
    const r0 = buildPlan(spilled.config).reloads[0]!;
    spilled.acts.push(
      { t: T0 + r0.startMs, kind: 'calm-reload-start', room: 'calm', who: r0.who },
      { t: T0 + r0.endMs + 45_000, kind: 'calm-reload-end', room: 'calm', who: r0.who },
    );
    const nextMin = spilled.calmMinutes.find((m) => m.start >= T0 + r0.endMs && m.start < T0 + r0.endMs + 45_000)!;
    nextMin.disconnects = 1;
    expect(rowOf(judgeSoak(spilled), 'Calm room, all the time').outcome).toBe('holds');

    // A reload that never writes calm-reload-end stays open instead of failing later disconnects.
    const open = healthyFixture();
    open.acts.push({ t: T0 + r0.startMs, kind: 'calm-reload-start', room: 'calm', who: r0.who });
    const later = open.calmMinutes.find((m) => m.start >= T0 + r0.endMs + 2 * MIN)!;
    later.disconnects = 1;
    expect(rowOf(judgeSoak(open), 'Calm room, all the time').outcome).toBe('holds');
  });

  test('bad overload periods stay in expected counts, missing stop is bad, and unusable minutes are excluded', () => {
    // a: all but two planned overload periods have unknown drops -> expected still includes them -> can-not-tell.
    const f = healthyFixture();
    f.acts = f.acts.filter((a) => a.kind !== 'overload-start' && a.kind !== 'overload-stop');
    const overloads = buildPlan(f.config).overloads;
    overloads.forEach((sp, i) => {
      f.acts.push({ t: T0 + sp.start, kind: 'overload-start', room: 'overload', people: 7 });
      if (i < 2) {
        f.acts.push({ t: T0 + sp.end, kind: 'overload-stop', room: 'overload', people: 0, detail: { droppedUp: 100, droppedDown: 10 } });
      } else {
        f.acts.push({ t: T0 + sp.end, kind: 'overload-stop', room: 'overload', people: 0, detail: { droppedUp: null, droppedDown: null } });
      }
    });
    expect(rowOf(judgeSoak(f), 'Calm room beside the overloaded one').outcome).toBe('can-not-tell');

    // b: last overload period without overload-stop counts as bad.
    const noStop = healthyFixture();
    noStop.acts = noStop.acts.filter((a) => a.kind !== 'overload-start' && a.kind !== 'overload-stop');
    for (let i = 0; i < overloads.length; i++) {
      const sp = overloads[i]!;
      noStop.acts.push({ t: T0 + sp.start, kind: 'overload-start', room: 'overload', people: 7 });
      if (i < 2) {
        noStop.acts.push({ t: T0 + sp.end, kind: 'overload-stop', room: 'overload', people: 0, detail: { droppedUp: 100, droppedDown: 10 } });
      } else {
        // leave the last period with no overload-stop at all
        break;
      }
    }
    const noStopRow = rowOf(judgeSoak(noStop), 'Calm room beside the overloaded one');
    expect(noStopRow.outcome).toBe('can-not-tell');
    expect(noStopRow.detail).toContain('excludedOverload=');

    // b: a minute with an unmeasured way (soundGoneMs null) is not usable in judgeCalmOverload.
    const badWay = healthyFixture();
    for (const m of badWay.calmMinutes) {
      if (m.overloadState === 'on') {
        m.ways = m.ways!.map((w, idx) => (idx === 0 ? { ...w, soundGoneMs: null, soundReason: 'no-melody' } : w));
      }
    }
    expect(rowOf(judgeSoak(badWay), 'Calm room beside the overloaded one').outcome).toBe('can-not-tell');
  });

  test('dead way in a minute touched by clock-step or calm rig-fault is unmeasured, while disconnect still fails', () => {
    const f = healthyFixture();
    const target = f.calmMinutes.find((m) => !m.reloading && !m.resting && m.start > T0 + 2 * HOUR + 10 * MIN)!;
    target.ways = target.ways!.map((w, idx) => (idx === 0 ? { ...w, picturesPerSecond: 0, frozenMs: null } : w));
    f.acts.push({ t: target.start + 5000, kind: 'rig-fault', room: 'calm', detail: { reason: 'glitch' } });
    expect(rowOf(judgeSoak(f), 'Calm room, all the time').outcome).toBe('holds');

    const withStep = healthyFixture();
    const target2 = withStep.calmMinutes.find((m) => !m.reloading && !m.resting && m.start > T0 + 2 * HOUR + 10 * MIN)!;
    target2.ways = target2.ways!.map((w, idx) => (idx === 0 ? { ...w, picturesPerSecond: 0, frozenMs: null } : w));
    withStep.acts.push({ t: target2.start + 5000, kind: 'clock-step', detail: { from: target2.start, to: target2.end, deltaMs: -5000 } });
    expect(rowOf(judgeSoak(withStep), 'Calm room, all the time').outcome).toBe('holds');

    // A disconnect in that same faulted minute still fails.
    target.disconnects = 1;
    expect(rowOf(judgeSoak(f), 'Calm room, all the time').outcome).toBe('fails');
  });

  test('unknown panicLines, calm counters, and api people return can-not-tell in all items and hold in one item', () => {
    const badValues: (number | null)[] = [Number.NaN, null, -3];
    for (const bad of badValues) {
      // panicLines invalid everywhere -> Server can-not-tell; in one sample -> holds.
      const pAll = healthyFixture();
      for (const s of pAll.samples) s.server.panicLines = bad;
      expect(rowOf(judgeSoak(pAll), 'Server').outcome).toBe('can-not-tell');
      const pOne = healthyFixture();
      pOne.samples[10]!.server.panicLines = bad;
      expect(rowOf(judgeSoak(pOne), 'Server').outcome).toBe('holds');

      // calmMinute disconnects/reconnects invalid everywhere -> both calm rows can-not-tell; in one -> hold.
      for (const field of ['disconnects', 'reconnects'] as const) {
        const mAll = healthyFixture();
        for (const m of mAll.calmMinutes) m[field] = bad;
        const mAllR = judgeSoak(mAll);
        expect(rowOf(mAllR, 'Calm room, all the time').outcome).toBe('can-not-tell');
        expect(rowOf(mAllR, 'Calm room beside the overloaded one').outcome).toBe('can-not-tell');

        const mOne = healthyFixture();
        const mid = mOne.calmMinutes.find((m) => !m.reloading && !m.resting && m.overloadState === 'on')!;
        mid[field] = bad;
        const mOneR = judgeSoak(mOne);
        expect(rowOf(mOneR, 'Calm room, all the time').outcome).toBe('holds');
        expect(rowOf(mOneR, 'Calm room beside the overloaded one').outcome).toBe('holds');

        // sample calm disconnects/reconnects invalid everywhere -> both calm rows can-not-tell; in one -> hold.
        const sAll = healthyFixture();
        for (const s of sAll.samples) s.calm[field] = bad;
        const sAllR = judgeSoak(sAll);
        expect(rowOf(sAllR, 'Calm room, all the time').outcome).toBe('can-not-tell');
        expect(rowOf(sAllR, 'Calm room beside the overloaded one').outcome).toBe('can-not-tell');

        const sOne = healthyFixture();
        const hit = sOne.samples.find((s) => s.t >= mid.start && s.t < mid.end)!;
        hit.calm[field] = bad;
        const sOneR = judgeSoak(sOne);
        expect(rowOf(sOneR, 'Calm room, all the time').outcome).toBe('holds');
        expect(rowOf(sOneR, 'Calm room beside the overloaded one').outcome).toBe('holds');
      }

      // invalid people count on any listed room -> apiRooms null -> room rows can-not-tell everywhere, hold for one sample.
      const rAll = healthyFixture();
      for (const s of rAll.samples) {
        s.apiRooms = [...(s.apiRooms ?? []), { name: 'ghost', people: bad as unknown as number }];
      }
      const rAllR = judgeSoak(rAll);
      expect(rowOf(rAllR, 'Rooms').outcome).toBe('can-not-tell');
      expect(rowOf(rAllR, 'People').outcome).toBe('can-not-tell');
      expect(rowOf(rAllR, 'The office').outcome).toBe('can-not-tell');

      const rOne = healthyFixture();
      rOne.samples[5]!.apiRooms!.push({ name: 'ghost', people: bad as unknown as number });
      const rOneR = judgeSoak(rOne);
      expect(rowOf(rOneR, 'Rooms').outcome).toBe('holds');
      expect(rowOf(rOneR, 'People').outcome).toBe('holds');
      expect(rowOf(rOneR, 'The office').outcome).toBe('holds');
    }
  });

  test('Memory detail names the highest rest and its time while keeping the first-to-last rule', () => {
    const f = healthyFixture();
    const afterHr = buildPlan(f.config).rests.filter((r) => T0 + r.end - 5000 >= T0 + HOUR);
    const spikeRest = afterHr[3]!;
    const spikeSample = f.samples.find((s) => Math.abs(s.t - (T0 + spikeRest.end - 5000)) <= 20_000)!;
    spikeSample.server.workingSetBytes = 500 * MB;
    const peakMin = Math.round((spikeSample.t - T0) / MIN);
    const row = rowOf(judgeSoak(f), 'Memory');
    expect(row.outcome).toBe('holds');
    expect(row.detail).toContain(`highest 500.0 MB at +${peakMin}m`);
  });
});
