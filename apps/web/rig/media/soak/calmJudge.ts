/** Pure judges for the two calm-room rows. */
import { median } from '../metrics/median.ts';
import type { Act, CalmComparison, CalmMinute, JudgeRow, Sample, SampleGap } from './types.ts';

const CALM_FROZEN_DELTA_MS = 500;
const CALM_SOUND_DELTA_MS = 200;
const EXPECTED_WAYS = 6;
const fmtTime = (t: number, t0: number): string => `+${Math.round((t - t0) / 1000)} s`;

export function hasRigFault(acts: readonly Act[], room: string | undefined, start: number, end: number): Act | undefined {
  return acts.find((a) => {
    if (a.kind !== 'rig-fault') return false;
    if (a.room && room && a.room !== room) return false;
    return a.t >= start - 5000 && a.t <= end + 5000;
  });
}

function minuteFault(m: CalmMinute): string | null {
  if (!m.ways || m.ways.length === 0) return null;
  if (m.ways.length < EXPECTED_WAYS) return `only ${m.ways.length}/${EXPECTED_WAYS} ways reported`;
  for (const w of m.ways) {
    if (w.picturesPerSecond <= 0 || w.frozenMs === null) {
      return `${w.viewer}<-${w.from} showed no new picture`;
    }
    if (w.soundGoneMs === null && w.soundReason === null) {
      return `${w.viewer}<-${w.from} carried no sound`;
    }
  }
  return null;
}

function minuteUnreadableReason(m: CalmMinute): string | null {
  if (!m.ways) return null;
  for (const w of m.ways) {
    if (w.soundGoneMs === null && w.soundReason !== null) {
      return `${w.viewer}<-${w.from} sound unreadable (${w.soundReason})`;
    }
  }
  return null;
}

export function judgeCalmAllTime(
  acts: readonly Act[],
  samples: readonly Sample[],
  calmMinutes: readonly CalmMinute[],
  t0: number,
  gaps: readonly SampleGap[],
): JudgeRow {
  const name = 'Calm room, all the time';
  const leaveAt = acts.find((a) => a.kind === 'calm-leave')?.t ?? Infinity;
  const activeMinutes = calmMinutes.filter((m) => m.start < leaveAt);
  const nonReload = activeMinutes.filter((m) => !m.reloading && !m.voided);

  if (activeMinutes.length === 0 && samples.length === 0) {
    return { name, outcome: 'can-not-tell', detail: 'no calm room observations recorded' };
  }
  const fault = hasRigFault(acts, 'calm', t0, Math.min(leaveAt, samples.at(-1)?.t ?? t0));
  if (fault) {
    return { name, outcome: 'can-not-tell', detail: `rig fault on calm room: ${String(fault.detail?.reason ?? 'unknown')}` };
  }

  for (const m of activeMinutes) {
    if (m.reloading) continue;
    if (m.disconnects > 0 || m.reconnects > 0) {
      return {
        name,
        outcome: 'fails',
        firstFailureAt: m.start,
        detail: `outside reload at ${fmtTime(m.start, t0)}: disconnects=${m.disconnects}, reconnects=${m.reconnects}`,
      };
    }
    if (!m.voided) {
      const dead = minuteFault(m);
      if (dead) {
        return {
          name,
          outcome: 'fails',
          firstFailureAt: m.start,
          detail: `at ${fmtTime(m.start, t0)}: ${dead}`,
        };
      }
    }
  }

  for (const s of samples) {
    if (s.t >= leaveAt || s.calm.reloadActive) continue;
    if (s.calm.disconnects > 0 || s.calm.reconnects > 0) {
      return {
        name,
        outcome: 'fails',
        firstFailureAt: s.t,
        detail: `outside reload at ${fmtTime(s.t, t0)}: disconnects=${s.calm.disconnects}, reconnects=${s.calm.reconnects}`,
      };
    }
  }

  if (activeMinutes.length === 0) {
    return { name, outcome: 'can-not-tell', detail: 'no calm room minute summaries recorded' };
  }
  const unreadable = nonReload.filter((m) => minuteUnreadableReason(m) !== null);
  if (nonReload.length > 0 && unreadable.length > nonReload.length / 3) {
    return {
      name,
      outcome: 'can-not-tell',
      detail: `${unreadable.length}/${nonReload.length} calm minutes unreadable (${minuteUnreadableReason(unreadable[0]!)})`,
    };
  }
  if (gaps.length > 0) {
    return { name, outcome: 'can-not-tell', detail: `sample gap of ${Math.round(gaps[0]!.ms / 1000)} s` };
  }
  return { name, outcome: 'holds', detail: `${activeMinutes.length} calm minutes, 0 disconnects/reconnects outside reloads` };
}

function overloadDroppedPackets(acts: readonly Act[]): { known: boolean; total: number } {
  const stops = acts.filter((a) => a.kind === 'overload-stop');
  if (stops.length === 0) return { known: false, total: 0 };
  let known = false;
  let total = 0;
  for (const s of stops) {
    const up = s.detail?.droppedUp;
    const down = s.detail?.droppedDown;
    if (typeof up === 'number' || typeof down === 'number') {
      known = true;
      total += (typeof up === 'number' ? up : 0) + (typeof down === 'number' ? down : 0);
    }
  }
  return { known, total };
}

/** Spans where an overload failed to start or exited early, running until the next overload-start. */
function failedOverloadSpans(acts: readonly Act[]): { start: number; end: number }[] {
  const sorted = [...acts].sort((a, b) => a.t - b.t);
  const starts = sorted.filter((a) => a.kind === 'overload-start');
  const faults = sorted.filter((a) => a.kind === 'rig-fault' && a.room === 'overload');
  const spans: { start: number; end: number }[] = [];
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i]!.t;
    const nextStart = starts[i + 1]?.t ?? Infinity;
    if (faults.some((f) => f.t >= start - 5000 && f.t < nextStart)) {
      spans.push({ start, end: nextStart });
    }
  }
  return spans;
}

export function judgeCalmOverload(
  acts: readonly Act[],
  calmMinutes: readonly CalmMinute[],
  gaps: readonly SampleGap[],
): { row: JudgeRow; summary: CalmComparison } {
  const name = 'Calm room beside the overloaded one';
  const badOverloads = failedOverloadSpans(acts);
  const touchesBadOverload = (m: CalmMinute) => badOverloads.some((s) => m.start < s.end && m.end > s.start);
  const excludedOverload = calmMinutes.filter((m) => !m.reloading && !m.resting && touchesBadOverload(m)).length;
  const nonReload = calmMinutes.filter(
    (m) =>
      !m.reloading &&
      !m.resting &&
      !touchesBadOverload(m) &&
      (m.overloadState ?? (m.overloadOn ? 'on' : 'off')) !== 'mixed',
  );
  const voidedCount = nonReload.filter((m) => m.voided).length;
  const usable = nonReload.filter((m) => !m.voided && m.frozenMs !== null && m.soundGoneMs !== null);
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
  if (nonReload.length > 0 && voidedCount > nonReload.length / 3) {
    return {
      row: { name, outcome: 'can-not-tell', detail: `${voidedCount}/${nonReload.length} calm minutes voided due to host load or throttling${extra}` },
      summary,
    };
  }
  const drops = overloadDroppedPackets(acts);
  if (drops.known && drops.total === 0) {
    return {
      row: { name, outcome: 'can-not-tell', detail: `no overload period dropped any packet on the shaped server link${extra}` },
      summary,
    };
  }
  if (on.length === 0 || off.length === 0) {
    return {
      row: { name, outcome: 'can-not-tell', detail: `need both overload-on and off minutes (on=${on.length}, off=${off.length}, voided=${voidedCount}${extra})` },
      summary,
    };
  }
  const dFrozen = summary.onMedianFrozenMs! - summary.offMedianFrozenMs!;
  const dSound = summary.onMedianSoundGoneMs! - summary.offMedianSoundGoneMs!;
  const detail = `frozen Δ=${Math.round(dFrozen)} ms (limit ${CALM_FROZEN_DELTA_MS}), sound Δ=${Math.round(dSound)} ms (limit ${CALM_SOUND_DELTA_MS}); on=${on.length}m off=${off.length}m voided=${voidedCount}${extra}`;
  if (dFrozen > CALM_FROZEN_DELTA_MS || dSound > CALM_SOUND_DELTA_MS) {
    return { row: { name, outcome: 'fails', detail }, summary };
  }
  if (gaps.length > 0) return { row: { name, outcome: 'can-not-tell', detail: `sample gap (${detail})` }, summary };
  return { row: { name, outcome: 'holds', detail }, summary };
}
