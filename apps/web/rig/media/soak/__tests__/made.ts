/** A healthy 8-hour run, made up, for the tests of the judges. */
import { buildConfig, buildPlan, minuteContext } from '../plan.ts';
import type { ServerEnd, ServerEndsRead } from '../serverEnds.ts';
import type { SessionLine } from '../sessions.ts';
import type { Act, CalmMinute, CalmWayMetric, Sample, SoakConfig, SoakReport, Span } from '../types.ts';

export const sixGoodWays = (): CalmWayMetric[] =>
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

export const MB = 1024 * 1024;
export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const T0 = 1_700_000_000_000;

export function baseConfig(rehearsal = false): SoakConfig {
  return buildConfig({
    recipeName: 'test-server',
    serverMemory: '1g',
    hours: 8,
    minutes: rehearsal ? 20 : undefined,
    seed: 1,
    startedAt: T0,
  });
}

export function makeSample(offsetMs: number, more: Partial<Sample> = {}): Sample {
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

export const CLEO = {
  sid: 'PA_cleo',
  tracks: [
    { source: 'camera', sid: 'TR_picture' },
    { source: 'microphone', sid: 'TR_sound' },
  ],
};

/** A look of `cleo` and of one other person every minute, and the loss of signalling at `lossMs`. */
export function sessionLines(untilMs: number, lossMs: number): SessionLine[] {
  const lines: SessionLine[] = [];
  for (let at = 10_000; at < untilMs; at += MIN) {
    lines.push({ t: T0 + at, k: 'self', who: 'cleo', me: structuredClone(CLEO) });
    lines.push({ t: T0 + at, k: 'seen', who: (at / MIN) % 2 < 1 ? 'ana' : 'ben', seen: structuredClone(CLEO) });
  }
  lines.push({ t: T0 + lossMs + 100, k: 'said', who: 'cleo', name: 'signalReconnecting' });
  lines.push({ t: T0 + lossMs + 1600, k: 'said', who: 'cleo', name: 'reconnected' });
  return lines.sort((a, b) => a.t - b.t);
}

/** The three acts a run writes for one rest. A mark counts only inside its own rest. */
export const restActs = (r: Span): Act[] => [
  { t: T0 + r.start, kind: 'rest-start' },
  { t: T0 + r.end - 5000, kind: 'rest-measure' },
  { t: T0 + r.end, kind: 'rest-end' },
];

/** A realistic 8-hour fixture: every minute, rest, reload, and planned office is present. */
export function healthyFixture() {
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
  for (const r of plan.rests) acts.push(...restActs(r));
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

  const loss = plan.reloads.find((r) => r.comesBack)!;
  const comesBack = { detail: { comesBack: true } };
  acts.push({ t: T0 + loss.startMs, kind: 'calm-reload-start', room: 'calm', who: 'cleo', ...comesBack });
  acts.push({ t: T0 + loss.startMs + 4000, kind: 'calm-reload-end', room: 'calm', who: 'cleo', ...comesBack });
  acts.sort((a, b) => a.t - b.t);

  return { config, acts, samples, calmMinutes, sessions: sessionLines(drainStartAt, loss.startMs) };
}

export const rowOf = (report: SoakReport, name: string) => {
  const found = report.rows.find((r) => r.name === name);
  if (!found) throw new Error(`missing row ${name}`);
  return found;
};

/** The same run as a program that tells who said what records it, with the reload acts of the plan. */
export function toldFixture() {
  const f = healthyFixture();
  for (const m of f.calmMinutes) Object.assign(m, { strayDisconnects: 0, strayReconnects: 0 });
  for (const s of f.samples) Object.assign(s.calm, { strayDisconnects: 0, strayReconnects: 0 });
  for (const r of buildPlan(f.config).reloads.filter((each) => !each.comesBack)) {
    f.acts.push({ t: T0 + r.startMs, kind: 'calm-reload-start', room: 'calm', who: r.who });
    f.acts.push({ t: T0 + r.startMs + 5000, kind: 'calm-reload-end', room: 'calm', who: r.who });
  }
  f.acts.sort((a, b) => a.t - b.t);
  return f;
}

export function serverEndsOf(ends: ServerEnd[], joinedRooms = ['calm'], more: Partial<ServerEndsRead> = {}): ServerEndsRead {
  return { ends, joinedRooms, badLines: 0, ...more };
}

export function makeEnd(t: number, room: string | null, participant = 'PA_1', code: number | null = 1000, msg = 'signalling connection closed'): ServerEnd {
  return { t, room, participant, msg, code, reason: null };
}

/** Healthy 8-hour fixture as our own server, with asked-for connection ends matching `acts`. */
export function ownFixture() {
  const f = healthyFixture();
  f.config = { ...f.config, recipeName: 'achilles-media test' };
  const ends: ServerEnd[] = [];
  const rooms = new Set<string>(['calm']);
  for (const a of f.acts) {
    if (a.kind === 'office-cut' && a.room) {
      rooms.add(a.room);
      ends.push(makeEnd(a.t + 500, a.room, `PA_${a.room}`));
    } else if (a.kind === 'calm-reload-start') {
      ends.push(makeEnd(a.t + 500, 'calm', 'PA_cleo'));
    } else if (a.kind === 'calm-leave') {
      ends.push(makeEnd(a.t + 500, 'calm', 'PA_ana'));
    }
  }
  ends.push(makeEnd(T0 + 60_000, 'churn-1', 'PA_churn'));
  ends.push(makeEnd(T0 + 90_000, 'overload', 'PA_over'));
  return { ...f, serverEnds: serverEndsOf(ends, [...rooms]) };
}
