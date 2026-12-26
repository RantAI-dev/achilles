/** Acts are on the run's own clock and both logs on wall time. This brings a time of a log onto the run's clock. */
import type { Act, Sample } from './types.ts';

/** Two offsets further apart than this can not both be right for a time between them. */
export const UNSURE_OFFSET_MS = 200;

/** A time on the run's clock: twice the same when it is sure, and else both readings. */
export type RunTimes = readonly [number, number];
export type ToRunClock = (wallMs: number) => RunTimes;

/**
 * For a folder whose samples have no offset: every step of the wall clock is in the acts. Near a backward step a
 * few times can be set back wrongly.
 */
export function bySteps(acts: readonly Act[]): (wallMs: number) => number {
  const steps = acts.filter((a) => a.kind === 'clock-step').sort((a, b) => a.t - b.t);
  return (wallMs) => steps.reduce((at, step) => (at >= step.t ? at - (Number(step.detail?.deltaMs) || 0) : at), wallMs);
}

/** Reads the offset of the samples before and after a time of a log. */
export function runClockOf(acts: readonly Act[], samples: readonly Sample[]): ToRunClock {
  const marks = samples
    .flatMap((s) => (Number.isFinite(s.wallOffsetMs) ? [{ wall: s.t + s.wallOffsetMs!, offset: s.wallOffsetMs! }] : []))
    .sort((a, b) => a.wall - b.wall);
  if (marks.length === 0) {
    const stepped = bySteps(acts);
    return (wallMs) => [stepped(wallMs), stepped(wallMs)];
  }
  return (wallMs) => {
    let low = 0;
    let high = marks.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (marks[mid]!.wall <= wallMs) low = mid + 1;
      else high = mid;
    }
    const before = wallMs - marks[Math.max(0, low - 1)]!.offset;
    const after = wallMs - marks[Math.min(low, marks.length - 1)]!.offset;
    return Math.abs(before - after) > UNSURE_OFFSET_MS ? [before, after] : [before, before];
  };
}
