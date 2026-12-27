/** Pure judges and readers for rest measurements and empty drain readings. */
import { plannedRests } from './plan.ts';
import type { Act, DrainReading, JudgeRow, RestReading, Sample, SampleGap, SoakConfig } from './types.ts';

const MB = 1024 * 1024;
const HOUR = 3_600_000;
const LATE_WINDOW_MS = 4 * HOUR;
const LATE_MIN_DURATION_MS = 5 * HOUR;
const LATE_TREND_LIMIT = 4 * MB;
const LATE_MIN_READINGS = 6;
const HANDLE_THREAD_DRIFT = 5;
const REST_LOOKBACK_MS = 25_000;
const REST_TAIL_MS = 5000;

const fmtMb = (bytes: number): string => `${(bytes / MB).toFixed(1)} MB`;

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
  return (num / den) * (points[points.length - 1]!.t - points[0]!.t);
}

function nearestInWindow(
  samples: readonly Sample[],
  target: number,
  from: number,
  to: number,
  accept: (s: Sample) => boolean,
): Sample | undefined {
  let best: Sample | undefined;
  for (const s of samples) {
    if (s.t < from || s.t > to || !accept(s)) continue;
    if (!best || Math.abs(s.t - target) < Math.abs(best.t - target)) best = s;
  }
  return best;
}

export function toRestReading(s: Sample): RestReading {
  return {
    t: s.t,
    memoryBytes: s.server.workingSetBytes,
    openFiles: s.server.openFiles,
    threads: s.server.threads,
    joinsSinceStart: s.joinsSinceStart,
    returnsSinceStart: s.returnsSinceStart,
  };
}

/**
 * One reading for each rest: the readable sample nearest to a mark, inside its own `rest-start` to `rest-end`.
 * A second mark of a rest adds nothing, and no sample counts twice.
 */
export function restSamples(
  acts: readonly Act[],
  samples: readonly Sample[],
  accept: (s: Sample) => boolean = () => true,
): Sample[] {
  const sorted = [...acts].sort((a, b) => a.t - b.t);
  const starts = sorted.filter((a) => a.kind === 'rest-start');
  const used = new Set<Sample>();
  return starts.flatMap((start, i) => {
    const before = starts[i + 1]?.t ?? Infinity;
    const own = sorted.filter((a) => a.t >= start.t && a.t < before);
    const end = own.find((a) => a.kind === 'rest-end');
    for (const mark of own.filter((a) => a.kind === 'rest-measure' && a.t <= (end?.t ?? before))) {
      const from = Math.max(start.t, mark.t - REST_LOOKBACK_MS);
      const to = end?.t ?? mark.t + REST_TAIL_MS;
      const found = nearestInWindow(samples, mark.t, from, to, (s) => !used.has(s) && accept(s));
      if (!found) continue;
      used.add(found);
      return [found];
    }
    return [];
  });
}

export function drainReading(acts: readonly Act[], samples: readonly Sample[]): DrainReading {
  const startAct = acts.find((a) => a.kind === 'drain-start');
  const endAct = acts.find((a) => a.kind === 'drain-end');
  const start = startAct
    ? nearestInWindow(samples, startAct.t, startAct.t - 20_000, startAct.t + 20_000, () => true)
    : undefined;
  const end = endAct
    ? nearestInWindow(samples, endAct.t, endAct.t - 20_000, endAct.t + 20_000, () => true)
    : undefined;
  return { start: start ? toRestReading(start) : null, end: end ? toRestReading(end) : null };
}

function plannedAfterHourCount(config: SoakConfig): number {
  return plannedRests(config).filter((r) => config.startedAt + r.end - REST_TAIL_MS >= config.startedAt + HOUR).length;
}

export function judgeMemory(
  config: SoakConfig,
  acts: readonly Act[],
  samples: readonly Sample[],
  gaps: readonly SampleGap[],
): JudgeRow {
  const name = 'Memory';
  const rests = restSamples(acts, samples, (s) => s.server.workingSetBytes !== null);
  if (config.rehearsal) {
    const shown = rests.map((s) => fmtMb(s.server.workingSetBytes!)).join(', ');
    return { name, outcome: 'can-not-tell', detail: `too short to tell (rehearsal; rests: ${shown || 'none'})` };
  }
  const planned = plannedRests(config).filter((r) => config.startedAt + r.end - REST_TAIL_MS >= config.startedAt + HOUR);
  const afterHour = rests.filter((s) => s.t >= config.startedAt + HOUR);
  if (afterHour.length < 2) {
    return { name, outcome: 'can-not-tell', detail: `need at least 2 rests after the first hour, got ${afterHour.length}` };
  }
  if (planned.length > 0 && afterHour.length < planned.length) {
    const lastPlannedAt = config.startedAt + planned.at(-1)!.end - REST_TAIL_MS;
    const hasLast = afterHour.some((s) => Math.abs(s.t - lastPlannedAt) <= REST_LOOKBACK_MS);
    return {
      name,
      outcome: 'can-not-tell',
      detail: hasLast
        ? `missing rest reading (${afterHour.length}/${planned.length} recorded)`
        : `last planned rest reading missing (${afterHour.length}/${planned.length} recorded)`,
    };
  }
  if (gaps.length > 0) return { name, outcome: 'can-not-tell', detail: `sample gap of ${Math.round(gaps[0]!.ms / 1000)} s` };
  const m0 = afterHour[0]!.server.workingSetBytes!;
  const mN = afterHour[afterHour.length - 1]!.server.workingSetBytes!;
  const limit = Math.max(m0 * 0.1, 10 * MB);
  const diff = mN - m0;
  const rise = linearSlopeRise(afterHour.map((s) => ({ t: s.t, v: s.server.workingSetBytes! })));
  let peak = afterHour[0]!;
  for (const s of afterHour) {
    if (s.server.workingSetBytes! > peak.server.workingSetBytes!) peak = s;
  }
  const peakMin = Math.round((peak.t - config.startedAt) / 60_000);
  let highestSample: Sample | undefined;
  for (const s of samples) {
    if (s.server.workingSetBytes === null) continue;
    if (!highestSample || s.server.workingSetBytes > highestSample.server.workingSetBytes!) highestSample = s;
  }
  const highNote = highestSample
    ? `, highest reading ${fmtMb(highestSample.server.workingSetBytes!)} at +${Math.round((highestSample.t - config.startedAt) / 60_000)}m`
    : '';
  const baseDetail = `first ${fmtMb(m0)}, last ${fmtMb(mN)}, diff ${fmtMb(diff)}, trend ${fmtMb(rise)}, limit ${fmtMb(limit)}`;
  const restHigh = `highest ${fmtMb(peak.server.workingSetBytes!)} at +${peakMin}m${highNote}`;
  if (config.durationMs < LATE_MIN_DURATION_MS) {
    const detail = `${baseDetail}, last 4 h skipped (plan < 5 h), ${restHigh}`;
    // Only a rise fails; a fall does not.
    if (diff > limit || rise > limit) {
      return { name, outcome: 'fails', firstFailureAt: afterHour[afterHour.length - 1]!.t, detail };
    }
    return { name, outcome: 'holds', detail };
  }
  const lateRests = rests.filter((s) => s.t >= config.startedAt + config.durationMs - LATE_WINDOW_MS);
  if (diff > limit || rise > limit) {
    const detail = `${baseDetail}, ${restHigh}`;
    return { name, outcome: 'fails', firstFailureAt: afterHour[afterHour.length - 1]!.t, detail };
  }
  if (lateRests.length < LATE_MIN_READINGS) {
    const detail = `${baseDetail}, last 4 h need at least ${LATE_MIN_READINGS} rests (got ${lateRests.length}), ${restHigh}`;
    return { name, outcome: 'can-not-tell', detail };
  }
  // 4 MB in 4 hours is 24 MB a day, so a server that runs for a month stays under 1 GB.
  const lateRise = linearSlopeRise(lateRests.map((s) => ({ t: s.t, v: s.server.workingSetBytes! })));
  const detail = `${baseDetail}, last 4 h trend ${fmtMb(lateRise)}, limit ${fmtMb(LATE_TREND_LIMIT)}, ${restHigh}`;
  if (lateRise > LATE_TREND_LIMIT) {
    return { name, outcome: 'fails', firstFailureAt: lateRests[lateRests.length - 1]!.t, detail };
  }
  return { name, outcome: 'holds', detail };
}

export function judgeFilesAndThreads(
  config: SoakConfig,
  acts: readonly Act[],
  samples: readonly Sample[],
  gaps: readonly SampleGap[],
): JudgeRow {
  const name = 'Open files, threads';
  const rests = restSamples(acts, samples, (s) => s.server.openFiles !== null && s.server.threads !== null);
  const pool = config.rehearsal ? rests : rests.filter((s) => s.t >= config.startedAt + HOUR);
  if (pool.length < 2) {
    return { name, outcome: 'can-not-tell', detail: `need at least 2 readable rest samples, got ${pool.length}` };
  }
  if (!config.rehearsal) {
    const plannedCount = plannedAfterHourCount(config);
    if (plannedCount > 0 && pool.length < plannedCount) {
      return {
        name,
        outcome: 'can-not-tell',
        detail: `missing readable rest reading (${pool.length}/${plannedCount} recorded)`,
      };
    }
  }
  const first = pool[0]!;
  const last = pool[pool.length - 1]!;
  const f0 = first.server.openFiles!;
  const t0v = first.server.threads!;
  const fdDiff = last.server.openFiles! - f0;
  const thDiff = last.server.threads! - t0v;
  const spikes: string[] = [];
  let consecutiveHigh = 0;
  let twoInRowAt: number | undefined;
  let twoInRowText = '';
  for (let i = 1; i < pool.length; i++) {
    const s = pool[i]!;
    const fHigh = s.server.openFiles! - f0 > HANDLE_THREAD_DRIFT;
    const tHigh = s.server.threads! - t0v > HANDLE_THREAD_DRIFT;
    if (fHigh || tHigh) {
      consecutiveHigh++;
      spikes.push(`+${Math.round((s.t - config.startedAt) / 60_000)}m(f=${s.server.openFiles},t=${s.server.threads})`);
      if (consecutiveHigh >= 2 && twoInRowAt === undefined) {
        twoInRowAt = s.t;
        twoInRowText = spikes.slice(-2).join(', ');
      }
    } else {
      consecutiveHigh = 0;
    }
  }
  const spikeNote = spikes.length > 0 ? `; spike(s): ${spikes.join(', ')}` : '';
  const detail = `files ${f0}->${last.server.openFiles} (${fdDiff >= 0 ? '+' : ''}${fdDiff}), threads ${t0v}->${last.server.threads} (${thDiff >= 0 ? '+' : ''}${thDiff})${spikeNote}`;
  if (fdDiff > HANDLE_THREAD_DRIFT || thDiff > HANDLE_THREAD_DRIFT) {
    return { name, outcome: 'fails', firstFailureAt: last.t, detail };
  }
  if (twoInRowAt !== undefined) {
    return { name, outcome: 'fails', firstFailureAt: twoInRowAt, detail: `two consecutive rests above +5 (${twoInRowText}); ${detail}` };
  }
  if (gaps.length > 0) return { name, outcome: 'can-not-tell', detail: `sample gap of ${Math.round(gaps[0]!.ms / 1000)} s (${detail})` };
  return { name, outcome: 'holds', detail };
}
