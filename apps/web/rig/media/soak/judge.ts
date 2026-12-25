/** Pure judge for the nine soak rows. A row that could not be measured is never `holds`. */
import { median } from '../metrics/median.ts';
import type {
  Act,
  CalmComparison,
  CalmMinute,
  DrainReading,
  JudgeRow,
  RestReading,
  Sample,
  SampleGap,
  SoakConfig,
  SoakNeeds,
  SoakReport,
} from './types.ts';

const MB = 1024 * 1024;
const HOUR = 3_600_000;
const GAP_LIMIT_MS = 60_000;
const ROOM_GONE_LEAVE_MS = 60_000;
const ROOM_GONE_DROP_MS = 90_000;
const PEOPLE_SETTLE_MS = 40_000;
const OFFICE_RETURN_MS = 30_000;
const OFFICE_GONE_MS = 90_000;
const CALM_FROZEN_DELTA_MS = 500;
const CALM_SOUND_DELTA_MS = 200;
const HANDLE_THREAD_DRIFT = 5;

const fmtMb = (bytes: number): string => `${(bytes / MB).toFixed(1)} MB`;
const fmtTime = (t: number, t0: number): string => `+${Math.round((t - t0) / 1000)} s`;

export function findGaps(samples: readonly Sample[]): SampleGap[] {
  const gaps: SampleGap[] = [];
  for (let i = 1; i < samples.length; i++) {
    const ms = samples[i]!.t - samples[i - 1]!.t;
    if (ms > GAP_LIMIT_MS) gaps.push({ from: samples[i - 1]!.t, to: samples[i]!.t, ms });
  }
  return gaps;
}

const gapTouches = (gaps: readonly SampleGap[], start: number, end: number): SampleGap | undefined =>
  gaps.find((g) => g.from < end && g.to > start);

function linearSlopeRise(points: readonly { t: number; v: number }[]): number {
  if (points.length < 2) return 0;
  const meanT = points.reduce((s, p) => s + p.t, 0) / points.length;
  const meanV = points.reduce((s, p) => s + p.v, 0) / points.length;
  let num = 0;
  let den = 0;
  for (const p of points) {
    num += (p.t - meanT) * (p.v - meanV);
    den += (p.t - meanT) ** 2;
  }
  if (den === 0) return 0;
  const slope = num / den;
  return slope * (points[points.length - 1]!.t - points[0]!.t);
}

function nearestSample(samples: readonly Sample[], at: number, toleranceMs = 20_000): Sample | undefined {
  let best: Sample | undefined;
  for (const s of samples) {
    if (Math.abs(s.t - at) <= toleranceMs && (!best || Math.abs(s.t - at) < Math.abs(best.t - at))) {
      best = s;
    }
  }
  return best;
}

function toRestReading(s: Sample): RestReading {
  return {
    t: s.t,
    memoryBytes: s.server.workingSetBytes,
    openFiles: s.server.openFiles,
    threads: s.server.threads,
    joinsSinceStart: s.joinsSinceStart,
    returnsSinceStart: s.returnsSinceStart,
  };
}

function restSamples(acts: readonly Act[], samples: readonly Sample[]): Sample[] {
  return acts
    .filter((a) => a.kind === 'rest-measure')
    .flatMap((mark) => {
      const found = nearestSample(samples, mark.t);
      return found ? [found] : [];
    });
}

function drainReading(acts: readonly Act[], samples: readonly Sample[]): DrainReading {
  const startAct = acts.find((a) => a.kind === 'drain-start');
  const endAct = acts.find((a) => a.kind === 'drain-end');
  const start = startAct ? nearestSample(samples, startAct.t) : undefined;
  const end = endAct ? nearestSample(samples, endAct.t) : undefined;
  return {
    start: start ? toRestReading(start) : null,
    end: end ? toRestReading(end) : null,
  };
}

function judgeServer(samples: readonly Sample[], t0: number, gaps: readonly SampleGap[]): JudgeRow {
  const name = 'Server';
  const pids = samples.map((s) => s.server.pid).filter((v): v is number => v !== null);
  if (samples.length === 0 || pids.length === 0) {
    return { name, outcome: 'can-not-tell', detail: 'no server process samples recorded' };
  }
  const firstPid = pids[0]!;
  for (const s of samples) {
    if (s.server.running === false) {
      return { name, outcome: 'fails', firstFailureAt: s.t, detail: `server stopped at ${fmtTime(s.t, t0)}` };
    }
    if (s.server.pid !== null && s.server.pid !== firstPid) {
      return { name, outcome: 'fails', firstFailureAt: s.t, detail: `pid changed ${firstPid} -> ${s.server.pid} at ${fmtTime(s.t, t0)}` };
    }
    if (s.server.restarts !== null && s.server.restarts > 0) {
      return { name, outcome: 'fails', firstFailureAt: s.t, detail: `restarts=${s.server.restarts} at ${fmtTime(s.t, t0)}` };
    }
    if (s.server.panicLines > 0) {
      const at = s.server.firstPanicAt ?? s.t;
      return { name, outcome: 'fails', firstFailureAt: at, detail: `panic line at ${fmtTime(at, t0)}: ${s.server.firstPanicText ?? 'panic'}` };
    }
  }
  if (gaps.length > 0) {
    return { name, outcome: 'can-not-tell', detail: `sample gap of ${Math.round(gaps[0]!.ms / 1000)} s` };
  }
  return { name, outcome: 'holds', detail: `same pid ${firstPid}, 0 restarts, 0 panic lines` };
}

function judgeMemory(
  config: SoakConfig,
  acts: readonly Act[],
  samples: readonly Sample[],
  gaps: readonly SampleGap[],
): JudgeRow {
  const name = 'Memory';
  const rests = restSamples(acts, samples).filter((s) => s.server.workingSetBytes !== null);
  if (config.rehearsal) {
    const shown = rests.map((s) => fmtMb(s.server.workingSetBytes!)).join(', ');
    return { name, outcome: 'can-not-tell', detail: `too short to tell (rehearsal; rests: ${shown || 'none'})` };
  }
  const afterHour = rests.filter((s) => s.t >= config.startedAt + HOUR);
  if (afterHour.length < 2) {
    return { name, outcome: 'can-not-tell', detail: `need at least 2 rests after the first hour, got ${afterHour.length}` };
  }
  if (gaps.length > 0) {
    return { name, outcome: 'can-not-tell', detail: `sample gap of ${Math.round(gaps[0]!.ms / 1000)} s` };
  }
  const m0 = afterHour[0]!.server.workingSetBytes!;
  const mN = afterHour[afterHour.length - 1]!.server.workingSetBytes!;
  const limit = Math.max(m0 * 0.1, 10 * MB);
  const diff = mN - m0;
  const rise = linearSlopeRise(afterHour.map((s) => ({ t: s.t, v: s.server.workingSetBytes! })));
  const detail = `first ${fmtMb(m0)}, last ${fmtMb(mN)}, diff ${fmtMb(diff)}, trend ${fmtMb(rise)}, limit ${fmtMb(limit)}`;
  if (Math.abs(diff) > limit || rise > limit) {
    return { name, outcome: 'fails', firstFailureAt: afterHour[afterHour.length - 1]!.t, detail };
  }
  return { name, outcome: 'holds', detail };
}

function judgeFilesAndThreads(
  config: SoakConfig,
  acts: readonly Act[],
  samples: readonly Sample[],
  gaps: readonly SampleGap[],
): JudgeRow {
  const name = 'Open files, threads';
  const rests = restSamples(acts, samples);
  const pool = config.rehearsal ? rests : rests.filter((s) => s.t >= config.startedAt + HOUR);
  if (pool.length < 2) {
    return { name, outcome: 'can-not-tell', detail: `need at least 2 rest samples, got ${pool.length}` };
  }
  const first = pool[0]!;
  const last = pool[pool.length - 1]!;
  if (first.server.openFiles === null || last.server.openFiles === null || first.server.threads === null || last.server.threads === null) {
    return { name, outcome: 'can-not-tell', detail: 'open files or threads could not be read' };
  }
  const fdDiff = last.server.openFiles - first.server.openFiles;
  const thDiff = last.server.threads - first.server.threads;
  const detail = `files ${first.server.openFiles}->${last.server.openFiles} (${fdDiff >= 0 ? '+' : ''}${fdDiff}), threads ${first.server.threads}->${last.server.threads} (${thDiff >= 0 ? '+' : ''}${thDiff})`;
  if (fdDiff > HANDLE_THREAD_DRIFT || thDiff > HANDLE_THREAD_DRIFT) {
    return { name, outcome: 'fails', firstFailureAt: last.t, detail };
  }
  if (gaps.length > 0) {
    return { name, outcome: 'can-not-tell', detail: `sample gap of ${Math.round(gaps[0]!.ms / 1000)} s (${detail})` };
  }
  return { name, outcome: 'holds', detail };
}

function judgeRooms(acts: readonly Act[], samples: readonly Sample[], t0: number, gaps: readonly SampleGap[]): JudgeRow {
  const name = 'Rooms';
  const apiSamples = samples.filter((s) => s.apiRooms !== null);
  if (apiSamples.length === 0) {
    return { name, outcome: 'can-not-tell', detail: 'no room list samples from the server API' };
  }
  const known = new Set<string>(['calm']);
  for (const a of acts) if (a.room) known.add(a.room);
  for (const s of apiSamples) {
    for (const r of s.apiRooms!) {
      if (!known.has(r.name)) {
        return { name, outcome: 'fails', firstFailureAt: s.t, detail: `unexpected room "${r.name}" at ${fmtTime(s.t, t0)}` };
      }
    }
  }
  const windows: { room: string; at: number; limitMs: number; closedUntil: number }[] = [];
  const openEmpty = new Map<string, { at: number; limitMs: number }>();
  for (const a of acts) {
    if (!a.room) continue;
    if (a.kind === 'calm-leave' || a.kind === 'churn-leave' || a.kind === 'office-end') {
      openEmpty.set(a.room, { at: a.t, limitMs: ROOM_GONE_LEAVE_MS });
    } else if (a.kind === 'churn-kill' || a.kind === 'churn-cut' || a.kind === 'office-cut') {
      openEmpty.set(a.room, { at: a.t, limitMs: ROOM_GONE_DROP_MS });
    } else if (a.kind === 'churn-start' || a.kind === 'churn-return' || a.kind === 'office-start' || a.kind === 'office-return') {
      const prev = openEmpty.get(a.room);
      if (prev) windows.push({ room: a.room, ...prev, closedUntil: a.t });
      openEmpty.delete(a.room);
    }
  }
  const endAll = Math.max(t0, apiSamples.at(-1)?.t ?? t0);
  for (const [room, prev] of openEmpty) {
    windows.push({ room, ...prev, closedUntil: endAll + 1 });
  }
  for (const { room, at, limitMs, closedUntil } of windows) {
    const startCheck = at + limitMs;
    if (closedUntil <= startCheck) continue;
    const hit = gapTouches(gaps, at, Math.min(closedUntil, startCheck + 15_000));
    const late = apiSamples.find((s) => s.t >= startCheck && s.t < closedUntil && s.apiRooms!.some((r) => r.name === room));
    if (late) {
      return { name, outcome: 'fails', firstFailureAt: late.t, detail: `room "${room}" still listed ${Math.round((late.t - at) / 1000)} s after emptying` };
    }
    if (hit) {
      return { name, outcome: 'can-not-tell', detail: `sample gap touched room "${room}" close window` };
    }
  }
  if (gaps.length > 0) {
    return { name, outcome: 'can-not-tell', detail: `sample gap of ${Math.round(gaps[0]!.ms / 1000)} s` };
  }
  return { name, outcome: 'holds', detail: `no stray rooms; ${windows.length} closed room(s) cleared on time` };
}

function judgePeople(acts: readonly Act[], samples: readonly Sample[], t0: number, gaps: readonly SampleGap[]): JudgeRow {
  const name = 'People';
  const apiSamples = samples.filter((s) => s.apiRooms !== null);
  if (apiSamples.length === 0) {
    return { name, outcome: 'can-not-tell', detail: 'no room list samples from the server API' };
  }
  const lastActByRoom = new Map<string, number>();
  const relevant = acts.filter((a) => a.room && a.kind !== 'rest-start' && a.kind !== 'rest-end');
  let idx = 0;
  let checked = 0;
  for (const s of apiSamples) {
    while (idx < relevant.length && relevant[idx]!.t <= s.t) {
      lastActByRoom.set(relevant[idx]!.room!, relevant[idx]!.t);
      idx++;
    }
    const listed = new Map(s.apiRooms!.map((r) => [r.name, r.people]));
    const rooms = new Set([...Object.keys(s.expectedPeopleByRoom), ...listed.keys()]);
    for (const room of rooms) {
      const last = lastActByRoom.get(room) ?? t0;
      if (s.t - last < PEOPLE_SETTLE_MS) continue;
      checked++;
      const expected = s.expectedPeopleByRoom[room] ?? 0;
      const actual = listed.get(room) ?? 0;
      if (actual !== expected) {
        return {
          name,
          outcome: 'fails',
          firstFailureAt: s.t,
          detail: `room "${room}" at ${fmtTime(s.t, t0)}: expected ${expected}, listed ${actual}`,
        };
      }
    }
  }
  if (checked === 0) return { name, outcome: 'can-not-tell', detail: 'no settled samples to compare participant counts' };
  if (gaps.length > 0) return { name, outcome: 'can-not-tell', detail: `sample gap of ${Math.round(gaps[0]!.ms / 1000)} s` };
  return { name, outcome: 'holds', detail: `${checked} settled room count checks matched` };
}

function judgeCalmAllTime(samples: readonly Sample[], calmMinutes: readonly CalmMinute[], t0: number, gaps: readonly SampleGap[]): JudgeRow {
  const name = 'Calm room, all the time';
  if (calmMinutes.length === 0 && samples.length === 0) {
    return { name, outcome: 'can-not-tell', detail: 'no calm room observations recorded' };
  }
  for (const m of calmMinutes) {
    if (m.reloading) continue;
    if (m.disconnects > 0 || m.reconnects > 0) {
      return {
        name,
        outcome: 'fails',
        firstFailureAt: m.start,
        detail: `outside reload at ${fmtTime(m.start, t0)}: disconnects=${m.disconnects}, reconnects=${m.reconnects}`,
      };
    }
  }
  for (const s of samples) {
    if (s.calm.reloadActive) continue;
    if (s.calm.disconnects > 0 || s.calm.reconnects > 0) {
      return {
        name,
        outcome: 'fails',
        firstFailureAt: s.t,
        detail: `outside reload at ${fmtTime(s.t, t0)}: disconnects=${s.calm.disconnects}, reconnects=${s.calm.reconnects}`,
      };
    }
  }
  if (calmMinutes.length === 0) {
    return { name, outcome: 'can-not-tell', detail: 'no calm room minute summaries recorded' };
  }
  if (gaps.length > 0) return { name, outcome: 'can-not-tell', detail: `sample gap of ${Math.round(gaps[0]!.ms / 1000)} s` };
  return { name, outcome: 'holds', detail: `${calmMinutes.length} calm minutes, 0 disconnects/reconnects outside reloads` };
}

function judgeCalmOverload(calmMinutes: readonly CalmMinute[], gaps: readonly SampleGap[]): { row: JudgeRow; summary: CalmComparison } {
  const name = 'Calm room beside the overloaded one';
  const nonReload = calmMinutes.filter((m) => !m.reloading);
  const voidedCount = nonReload.filter((m) => m.voided).length;
  const usable = nonReload.filter((m) => !m.voided && m.frozenMs !== null && m.soundGoneMs !== null);
  const on = usable.filter((m) => m.overloadOn);
  const off = usable.filter((m) => !m.overloadOn);
  const summary: CalmComparison = {
    onMedianFrozenMs: median(on.map((m) => m.frozenMs!)) ?? null,
    offMedianFrozenMs: median(off.map((m) => m.frozenMs!)) ?? null,
    onMedianSoundGoneMs: median(on.map((m) => m.soundGoneMs!)) ?? null,
    offMedianSoundGoneMs: median(off.map((m) => m.soundGoneMs!)) ?? null,
    onMinutes: on.length,
    offMinutes: off.length,
  };
  if (nonReload.length > 0 && voidedCount > nonReload.length / 3) {
    return {
      row: { name, outcome: 'can-not-tell', detail: `${voidedCount}/${nonReload.length} calm minutes voided due to host load or throttling` },
      summary,
    };
  }
  if (on.length === 0 || off.length === 0) {
    return {
      row: { name, outcome: 'can-not-tell', detail: `need both overload-on and off minutes (on=${on.length}, off=${off.length}, voided=${voidedCount})` },
      summary,
    };
  }
  const dFrozen = summary.onMedianFrozenMs! - summary.offMedianFrozenMs!;
  const dSound = summary.onMedianSoundGoneMs! - summary.offMedianSoundGoneMs!;
  const detail = `frozen Δ=${Math.round(dFrozen)} ms (limit ${CALM_FROZEN_DELTA_MS}), sound Δ=${Math.round(dSound)} ms (limit ${CALM_SOUND_DELTA_MS}); on=${on.length}m off=${off.length}m voided=${voidedCount}`;
  if (dFrozen > CALM_FROZEN_DELTA_MS || dSound > CALM_SOUND_DELTA_MS) {
    return { row: { name, outcome: 'fails', detail }, summary };
  }
  if (gaps.length > 0) return { row: { name, outcome: 'can-not-tell', detail: `sample gap (${detail})` }, summary };
  return { row: { name, outcome: 'holds', detail }, summary };
}

function judgeOffice(acts: readonly Act[], samples: readonly Sample[], t0: number, gaps: readonly SampleGap[]): JudgeRow {
  const name = 'The office';
  const apiSamples = samples.filter((s) => s.apiRooms !== null);
  const cuts = acts.filter((a) => a.kind === 'office-cut' && a.room);
  if (cuts.length === 0 || apiSamples.length === 0) {
    return { name, outcome: 'can-not-tell', detail: cuts.length === 0 ? 'no office cut occurred' : 'no server API samples' };
  }
  for (const cut of cuts) {
    const room = cut.room!;
    const size = cut.people ?? 15;
    const ret = acts.find((a) => a.kind === 'office-return' && a.room === room && a.t >= cut.t);
    if (ret) {
      const deadline = ret.t + OFFICE_RETURN_MS;
      const seen = apiSamples.some(
        (s) => s.t >= ret.t && s.t <= deadline + 10_000 && (s.apiRooms!.find((r) => r.name === room)?.people ?? 0) >= size,
      );
      if (!seen) {
        const hit = gapTouches(gaps, ret.t, deadline);
        if (hit) return { name, outcome: 'can-not-tell', detail: `sample gap during office "${room}" return` };
        return { name, outcome: 'fails', firstFailureAt: deadline, detail: `office "${room}" did not reach ${size} within 30 s of return (${fmtTime(ret.t, t0)})` };
      }
    } else {
      const deadline = cut.t + OFFICE_GONE_MS;
      const still = apiSamples.find(
        (s) => s.t >= deadline && (s.apiRooms!.find((r) => r.name === room)?.people ?? 0) > 0,
      );
      if (still) {
        const count = still.apiRooms!.find((r) => r.name === room)?.people ?? 0;
        return { name, outcome: 'fails', firstFailureAt: still.t, detail: `office "${room}" still had ${count} people 90 s after cut` };
      }
      if (gapTouches(gaps, cut.t, deadline)) {
        return { name, outcome: 'can-not-tell', detail: `sample gap during office "${room}" drain` };
      }
    }
  }
  return { name, outcome: 'holds', detail: `${cuts.length} office cut(s) matched return/drain rules` };
}

function judgeRun(config: SoakConfig, actualMs: number, stopReason: string | undefined, gaps: readonly SampleGap[]): JudgeRow {
  const name = 'The run';
  if (stopReason) {
    return { name, outcome: 'fails', detail: `stopped early after ${Math.round(actualMs / 60_000)} min: ${stopReason}` };
  }
  if (actualMs < config.durationMs - 15_000) {
    return { name, outcome: 'fails', detail: `ran ${Math.round(actualMs / 1000)} s of ${Math.round(config.durationMs / 1000)} s asked` };
  }
  if (gaps.length > 0) {
    const worst = Math.max(...gaps.map((g) => g.ms));
    return { name, outcome: 'can-not-tell', detail: `${gaps.length} sample gap(s) > 60 s (longest ${Math.round(worst / 1000)} s)` };
  }
  return { name, outcome: 'holds', detail: `ran full ${Math.round(actualMs / 60_000)} min with no sample gap > 60 s` };
}

function computeNeeds(samples: readonly Sample[], diskWrittenBytes: number | null): SoakNeeds {
  const mems = samples.map((s) => s.totalContainerMemoryMb).filter((v): v is number => v !== null);
  const peakContainerMemoryMb = mems.length > 0 ? Math.max(...mems) : null;
  let peakCpuCores: number | null = null;
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1]!;
    const b = samples[i]!;
    if (a.totalContainerCpuMs === null || b.totalContainerCpuMs === null) continue;
    const wall = b.t - a.t;
    if (wall <= 0) continue;
    const cores = Math.max(0, (b.totalContainerCpuMs - a.totalContainerCpuMs) / wall);
    if (peakCpuCores === null || cores > peakCpuCores) peakCpuCores = Number(cores.toFixed(2));
  }
  const actualMs = samples.length >= 2 ? samples[samples.length - 1]!.t - samples[0]!.t : 0;
  const diskWrittenPerHourMb =
    diskWrittenBytes !== null && actualMs > 0
      ? Number(((diskWrittenBytes / MB) * (HOUR / actualMs)).toFixed(1))
      : null;
  return { peakContainerMemoryMb, diskWrittenPerHourMb, peakCpuCores };
}

/** Evaluates all nine soak rows from recorded files. */
export function judgeSoak(given: {
  config: SoakConfig;
  acts: readonly Act[];
  samples: readonly Sample[];
  calmMinutes: readonly CalmMinute[];
  diskWrittenBytes?: number | null;
}): SoakReport {
  const { config, acts, samples, calmMinutes, diskWrittenBytes = null } = given;
  const t0 = config.startedAt;
  const lastT = Math.max(
    t0,
    samples.at(-1)?.t ?? t0,
    acts.at(-1)?.t ?? t0,
  );
  const actualMs = lastT - t0;
  const stopReason = acts.find((a) => a.kind === 'stop-reason')?.detail?.reason as string | undefined;
  const gaps = findGaps(samples);
  const calmOverload = judgeCalmOverload(calmMinutes, gaps);

  const rows: JudgeRow[] = [
    judgeServer(samples, t0, gaps),
    judgeMemory(config, acts, samples, gaps),
    judgeFilesAndThreads(config, acts, samples, gaps),
    judgeRooms(acts, samples, t0, gaps),
    judgePeople(acts, samples, t0, gaps),
    judgeCalmAllTime(samples, calmMinutes, t0, gaps),
    calmOverload.row,
    judgeOffice(acts, samples, t0, gaps),
    judgeRun(config, actualMs, stopReason, gaps),
  ];

  const rests = restSamples(acts, samples).map(toRestReading);
  const firstRest = rests.find((r) => r.memoryBytes !== null);
  const lastRest = [...rests].reverse().find((r) => r.memoryBytes !== null);
  const joinsDiff = firstRest && lastRest ? lastRest.joinsSinceStart - firstRest.joinsSinceStart : 0;
  const memoryPerJoinBytes =
    firstRest && lastRest && joinsDiff > 0
      ? (lastRest.memoryBytes! - firstRest.memoryBytes!) / joinsDiff
      : null;

  return {
    pass: rows.every((r) => r.outcome === 'holds'),
    recipeName: config.recipeName,
    rehearsal: config.rehearsal,
    seed: config.seed,
    durationMs: config.durationMs,
    actualMs,
    stopReason,
    rows,
    rests,
    memoryPerJoinBytes,
    drain: drainReading(acts, samples),
    gaps,
    needs: computeNeeds(samples, diskWrittenBytes),
    calmSummary: calmOverload.summary,
  };
}
