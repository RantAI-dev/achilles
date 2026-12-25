/** Pure judges for the two calm-room rows. */
import { median } from '../metrics/median.ts';
import { BAD_SOUND_SHARE, MAX_BAD_MINUTES, soundByWay, type ReadMinute } from './calmSound.ts';
import { buildPlan, minuteContext, planAsRun } from './plan.ts';
import { absences, lostReloads, reloadSpans } from './reloads.ts';
import type { Act, CalmComparison, CalmMinute, JudgeRow, Sample, SampleGap, SoakConfig, WaySound } from './types.ts';

const MINUTE_MS = 60_000;
const CALM_FROZEN_DELTA_MS = 500;
const CALM_SOUND_DELTA_MS = 200;
/** A way that lost this share of the judged time carried no sound at all. */
const SILENT_SHARE = 0.95;
const EXPECTED_WAYS = 6;
const MIN_MEASURED_SHARE = 0.9;
const MAX_HOLE_MINUTES = 3;
const MAX_RELOAD_EXCLUSIONS = 2;
const OVERLOAD_START_TOLERANCE_MS = 30_000;
const fmtTime = (t: number, t0: number): string => `+${Math.round((t - t0) / 1000)} s`;

export function hasRigFault(acts: readonly Act[], room: string | undefined, start: number, end: number): Act | undefined {
  return acts.find((a) => {
    if (a.kind !== 'rig-fault') return false;
    if (a.room && room && a.room !== room) return false;
    return a.t >= start - 5000 && a.t <= end + 5000;
  });
}

function deadWayFault(m: CalmMinute, away: ReadonlySet<string>): string | null {
  if (!m.ways || m.ways.length === 0) return null;
  if (m.ways.length < EXPECTED_WAYS) return `only ${m.ways.length}/${EXPECTED_WAYS} ways reported`;
  for (const w of m.ways) {
    if (away.has(w.viewer) || away.has(w.from)) continue;
    if (w.picturesPerSecond <= 0 || w.frozenMs === null) {
      return `${w.viewer}<-${w.from} showed no new picture`;
    }
    const silent = w.soundGoneMs !== null && w.soundGoneMs >= SILENT_SHARE * (w.soundJudgedMs ?? m.end - m.start);
    if (silent || (w.soundGoneMs === null && w.soundReason === null)) {
      return `${w.viewer}<-${w.from} carried no sound`;
    }
  }
  return null;
}

function hasClockStep(acts: readonly Act[], start: number, end: number): boolean {
  return acts.some((a) => {
    if (a.kind !== 'clock-step') return false;
    const from = typeof a.detail?.from === 'number' ? a.detail.from : a.t;
    const to = typeof a.detail?.to === 'number' ? a.detail.to : a.t;
    return from < end && to > start;
  });
}

const inSpans = (spans: readonly { start: number; end: number }[], start: number, end: number): boolean =>
  spans.some((sp) => start < sp.end && end > sp.start);

/** The minutes before the leaving whose ways say something. */
function readMinutes(acts: readonly Act[], minutes: readonly CalmMinute[], leaveAt: number): ReadMinute[] {
  const spans = reloadSpans(acts, leaveAt);
  const away = absences(spans);
  return minutes.flatMap((m) => {
    if (m.start >= leaveAt || m.voided || hasClockStep(acts, m.start, m.end) || hasRigFault(acts, 'calm', m.start, m.end)) return [];
    // A folder that does not say who said what excuses the whole minute of a reload.
    if (m.strayDisconnects === undefined && (m.reloading || inSpans(spans, m.start, m.end))) return [];
    return [{ minute: m, absent: new Set(away.filter((a) => a.start < m.end && a.end > m.start).map((a) => a.who)) }];
  });
}

export function calmSound(acts: readonly Act[], minutes: readonly CalmMinute[], lastT: number): WaySound[] {
  return soundByWay(readMinutes(acts, minutes, acts.find((a) => a.kind === 'calm-leave')?.t ?? lastT));
}

function hasBadSampleCalm(samples: readonly Sample[], start: number, end: number): boolean {
  return samples.some(
    (s) => s.t >= start && s.t < end && (s.calm.disconnects === null || s.calm.reconnects === null),
  );
}

function isMeasuredMinute(m: CalmMinute | undefined, acts: readonly Act[], samples: readonly Sample[]): boolean {
  if (!m || m.voided) return false;
  if (m.disconnects === null || m.reconnects === null) return false;
  if (hasBadSampleCalm(samples, m.start, m.end)) return false;
  if (!m.ways || m.ways.length < EXPECTED_WAYS) return false;
  if (hasRigFault(acts, 'calm', m.start, m.end)) return false;
  if (hasClockStep(acts, m.start, m.end)) return false;
  return m.ways.every((w) => w.picturesPerSecond > 0 && w.frozenMs !== null && w.soundGoneMs !== null);
}

function worstWayText(minutes: readonly CalmMinute[], t0: number): string {
  let worst: { frozenMs: number; t: number; way: string } | null = null;
  for (const m of minutes) {
    for (const w of m.ways ?? []) {
      if (w.frozenMs === null) continue;
      if (!worst || w.frozenMs > worst.frozenMs) {
        worst = { frozenMs: w.frozenMs, t: m.start, way: `${w.viewer}<-${w.from}` };
      }
    }
  }
  return worst ? `worst ${worst.frozenMs} ms at ${fmtTime(worst.t, t0)} (${worst.way})` : 'worst unknown';
}

export function judgeCalmAllTime(
  config: SoakConfig,
  acts: readonly Act[],
  samples: readonly Sample[],
  calmMinutes: readonly CalmMinute[],
  t0: number,
  lastT: number,
  gaps: readonly SampleGap[],
): JudgeRow {
  const name = 'Calm room, all the time';
  const leaveAt = acts.find((a) => a.kind === 'calm-leave')?.t ?? lastT;
  const spans = reloadSpans(acts, leaveAt);
  const activeMinutes = calmMinutes.filter((m) => m.start < leaveAt);
  const read = readMinutes(acts, activeMinutes, leaveAt);
  const absentIn = new Map(read.map((r) => [r.minute, r.absent]));

  if (activeMinutes.length === 0 && samples.length === 0) {
    return { name, outcome: 'can-not-tell', detail: 'no calm room observations recorded' };
  }

  // Real failures always take priority over coverage gaps.
  for (const m of activeMinutes) {
    // A folder that does not say who said what excuses the whole minute of a reload.
    const tells = m.strayDisconnects !== undefined;
    if (!tells && (m.reloading || inSpans(spans, m.start, m.end))) continue;
    const disconnects = tells ? m.strayDisconnects! : m.disconnects;
    const reconnects = tells ? m.strayReconnects! : m.reconnects;
    if ((disconnects !== null && disconnects > 0) || (reconnects !== null && reconnects > 0)) {
      return {
        name,
        outcome: 'fails',
        firstFailureAt: m.start,
        detail: `outside reload at ${fmtTime(m.start, t0)}: disconnects=${disconnects}, reconnects=${reconnects}`,
      };
    }
    const absent = absentIn.get(m);
    if (absent) {
      const dead = deadWayFault(m, absent);
      if (dead) return { name, outcome: 'fails', firstFailureAt: m.start, detail: `at ${fmtTime(m.start, t0)}: ${dead}` };
    }
  }
  for (const s of samples) {
    const tells = s.calm.strayDisconnects !== undefined;
    if (s.t >= leaveAt || (!tells && (s.calm.reloadActive || inSpans(spans, s.t, s.t + 1)))) continue;
    const disconnects = tells ? s.calm.strayDisconnects! : s.calm.disconnects;
    const reconnects = tells ? s.calm.strayReconnects! : s.calm.reconnects;
    if ((disconnects !== null && disconnects > 0) || (reconnects !== null && reconnects > 0)) {
      return {
        name,
        outcome: 'fails',
        firstFailureAt: s.t,
        detail: `outside reload at ${fmtTime(s.t, t0)}: disconnects=${disconnects}, reconnects=${reconnects}`,
      };
    }
  }
  const worst = soundByWay(read).sort((a, b) => b.badMinutes - a.badMinutes)[0];
  if (worst && worst.badMinutes > MAX_BAD_MINUTES) {
    const percent = (share: number) => `${Math.round(share * 100)}%`;
    return {
      name,
      outcome: 'fails',
      firstFailureAt: worst.firstBadAt,
      detail: `${worst.way} was silent for more than ${percent(BAD_SOUND_SHARE)} of ${worst.badMinutes} minutes, ` +
        `the first at ${fmtTime(worst.firstBadAt!, t0)}, at most ${percent(worst.highestShare)}`,
    };
  }
  const lost = lostReloads(acts)[0];
  if (lost) {
    const text = String(lost.detail?.error ?? 'no text');
    return { name, outcome: 'can-not-tell', detail: `calm-error of ${lost.who} at ${fmtTime(lost.t, t0)}: ${text}` };
  }

  const plan = planAsRun(config, acts);
  const reloadUsed = new Array<number>(plan.reloads.length).fill(0);
  const slotCount = Math.max(0, Math.floor((leaveAt - t0) / MINUTE_MS));
  let expected = 0;
  let measured = 0;
  let hole = 0;
  let longestHole = 0;
  const measuredMinutes: CalmMinute[] = [];

  for (let i = 0; i < slotCount; i++) {
    const slotStart = t0 + i * MINUTE_MS;
    const slotEnd = slotStart + MINUTE_MS;
    const match = activeMinutes.find((m) => m.start >= slotStart - 10_000 && m.start < slotEnd - 10_000);
    const relStart = slotStart - t0;
    const relEnd = slotEnd - t0;
    const reloadIdx = plan.reloads.findIndex((r) => relStart < r.endMs && relEnd > r.startMs);
    if (reloadIdx >= 0 && reloadUsed[reloadIdx]! < MAX_RELOAD_EXCLUSIONS) {
      reloadUsed[reloadIdx]!++;
      continue;
    }
    expected++;
    if (isMeasuredMinute(match, acts, samples)) {
      measured++;
      hole = 0;
      measuredMinutes.push(match!);
    } else {
      hole++;
      if (hole > longestHole) longestHole = hole;
    }
  }

  const summary = `${measured}/${expected} measured, longestHole=${longestHole}m, ${worstWayText(measuredMinutes, t0)}`;
  if (expected === 0) return { name, outcome: 'can-not-tell', detail: 'no expected calm minutes' };
  if (measured / expected < MIN_MEASURED_SHARE) {
    return { name, outcome: 'can-not-tell', detail: `coverage below 90%: ${summary}` };
  }
  if (longestHole > MAX_HOLE_MINUTES) {
    return { name, outcome: 'can-not-tell', detail: `unmeasured hole > 3 min: ${summary}` };
  }
  if (gaps.length > 0) {
    return { name, outcome: 'can-not-tell', detail: `sample gap of ${Math.round(gaps[0]!.ms / 1000)} s (${summary})` };
  }
  return { name, outcome: 'holds', detail: summary };
}

/** Spans where a planned overload missed its start/stop, faulted, lacked either drop direction, or dropped zero packets. */
function failedOverloadSpans(config: SoakConfig, acts: readonly Act[]): { start: number; end: number }[] {
  const t0 = config.startedAt;
  const planned = buildPlan(config).overloads;
  const sorted = [...acts].sort((a, b) => a.t - b.t);
  const starts = sorted.filter((a) => a.kind === 'overload-start');
  const stops = sorted.filter((a) => a.kind === 'overload-stop');
  const faults = sorted.filter((a) => a.kind === 'rig-fault' && a.room === 'overload');
  const spans: { start: number; end: number }[] = [];
  for (let i = 0; i < planned.length; i++) {
    const pStart = t0 + planned[i]!.start;
    const nextPStart = i + 1 < planned.length ? t0 + planned[i + 1]!.start : Infinity;
    const startAct = starts.find((a) => Math.abs(a.t - pStart) <= OVERLOAD_START_TOLERANCE_MS);
    const hasFault = faults.some((f) => f.t >= pStart - 5000 && f.t < nextPStart);
    const stopAct = startAct ? stops.find((st) => st.t >= startAct.t && st.t < nextPStart) : undefined;
    const up = stopAct?.detail?.droppedUp;
    const down = stopAct?.detail?.droppedDown;
    const bothKnown = typeof up === 'number' && typeof down === 'number';
    const good = startAct !== undefined && stopAct !== undefined && !hasFault && bothKnown && up + down > 0;
    if (!good) {
      spans.push({ start: pStart, end: nextPStart });
    }
  }
  return spans;
}

export function judgeCalmOverload(
  config: SoakConfig,
  acts: readonly Act[],
  samples: readonly Sample[],
  calmMinutes: readonly CalmMinute[],
  lastT: number,
  gaps: readonly SampleGap[],
): { row: JudgeRow; summary: CalmComparison } {
  const name = 'Calm room beside the overloaded one';
  const t0 = config.startedAt;
  const leaveAt = acts.find((a) => a.kind === 'calm-leave')?.t ?? lastT;
  const spans = reloadSpans(acts, leaveAt);
  const plan = planAsRun(config, acts);
  const badOverloads = failedOverloadSpans(config, acts);
  const touchesBadOverload = (m: { start: number; end: number }) => badOverloads.some((s) => m.start < s.end && m.end > s.start);
  const isReloading = (m: CalmMinute) => m.reloading || inSpans(spans, m.start, m.end);

  let expectedOn = 0;
  let expectedOff = 0;
  const slotCount = Math.max(0, Math.floor((leaveAt - t0) / MINUTE_MS));
  for (let i = 0; i < slotCount; i++) {
    const relStart = i * MINUTE_MS;
    const relEnd = relStart + MINUTE_MS;
    const ctx = minuteContext(plan, relStart, relEnd);
    if (ctx.reloading || ctx.resting || ctx.overloadState === 'mixed') continue;
    // Expected counts come from the plan, including bad overload periods.
    if (ctx.overloadState === 'on') expectedOn++;
    else expectedOff++;
  }

  const excludedOverload = calmMinutes.filter((m) => !isReloading(m) && !m.resting && touchesBadOverload(m)).length;
  const nonReload = calmMinutes.filter(
    (m) =>
      !isReloading(m) &&
      !m.resting &&
      !touchesBadOverload(m) &&
      (m.overloadState ?? (m.overloadOn ? 'on' : 'off')) !== 'mixed',
  );
  const voidedCount = nonReload.filter((m) => m.voided || hasClockStep(acts, m.start, m.end)).length;
  const usable = nonReload.filter(
    (m) => isMeasuredMinute(m, acts, samples) && m.frozenMs !== null && m.soundGoneMs !== null,
  );
  const on = usable.filter((m) => (m.overloadState ? m.overloadState === 'on' : m.overloadOn));
  const off = usable.filter((m) => (m.overloadState ? m.overloadState === 'off' : !m.overloadOn));
  const summary: CalmComparison = {
    onMedianFrozenMs: median(on.map((m) => m.frozenMs!)) ?? null,
    offMedianFrozenMs: median(off.map((m) => m.frozenMs!)) ?? null,
    onMedianSoundGoneMs: median(on.map((m) => m.soundGoneMs!)) ?? null,
    offMedianSoundGoneMs: median(off.map((m) => m.soundGoneMs!)) ?? null,
    onMinutes: on.length,
    offMinutes: off.length,
  };
  const extra = excludedOverload > 0 ? ` excludedOverload=${excludedOverload}` : '';
  const minOn = Math.max(2, Math.ceil(expectedOn / 2));
  const minOff = Math.max(2, Math.ceil(expectedOff / 2));
  if (nonReload.length > 0 && voidedCount > nonReload.length / 3) {
    return {
      row: { name, outcome: 'can-not-tell', detail: `${voidedCount}/${nonReload.length} calm minutes voided due to host load or throttling${extra}` },
      summary,
    };
  }
  if (on.length < minOn || off.length < minOff) {
    return {
      row: {
        name,
        outcome: 'can-not-tell',
        detail: `insufficient calm minutes (on=${on.length}/${expectedOn} need >=${minOn}, off=${off.length}/${expectedOff} need >=${minOff}, voided=${voidedCount}${extra})`,
      },
      summary,
    };
  }
  const dFrozen = summary.onMedianFrozenMs! - summary.offMedianFrozenMs!;
  const dSound = summary.onMedianSoundGoneMs! - summary.offMedianSoundGoneMs!;
  const detail = `frozen Δ=${Math.round(dFrozen)} ms (limit ${CALM_FROZEN_DELTA_MS}), sound Δ=${Math.round(dSound)} ms (limit ${CALM_SOUND_DELTA_MS}); on=${on.length}/${expectedOn}m off=${off.length}/${expectedOff}m voided=${voidedCount}${extra}`;
  if (dFrozen > CALM_FROZEN_DELTA_MS || dSound > CALM_SOUND_DELTA_MS) {
    return { row: { name, outcome: 'fails', detail }, summary };
  }
  if (gaps.length > 0) return { row: { name, outcome: 'can-not-tell', detail: `sample gap (${detail})` }, summary };
  return { row: { name, outcome: 'holds', detail }, summary };
}
