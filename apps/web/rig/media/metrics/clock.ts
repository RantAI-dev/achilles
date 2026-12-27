/** The audio clock of a page against `Date.now()`, from its `clock` and `melody-start` events. */
import type { MelodyStartEvent, PersonNo, RigEvent, StepMark } from '../types';

const JUMP_MS = 5;

export interface AudioClock {
  /** `t - ctx * 1000` of the sample nearest to a time; null when the page logged none. */
  offsetAt(t: number): number | null;
  /**
   * Where the offset had moved by more than 5 ms since the sample before, and by how much. `before` is
   * the time of the sample before that one: what moved the clock lies between it and `t`.
   */
  jumps: { t: number; ms: number; before: number }[];
}

export function audioClock(events: readonly RigEvent[], who: string): AudioClock {
  const samples: { t: number; offset: number }[] = [];
  for (const e of events) {
    if (e.k === 'clock' && e.who === who) samples.push({ t: e.t, offset: e.t - e.ctx * 1000 });
  }
  samples.sort((a, b) => a.t - b.t);
  const jumps: AudioClock['jumps'] = [];
  for (let i = 1; i < samples.length; i++) {
    const ms = samples[i]!.offset - samples[i - 1]!.offset;
    if (Math.abs(ms) > JUMP_MS) jumps.push({ t: samples[i]!.t, ms, before: samples[Math.max(0, i - 2)]!.t });
  }
  return {
    jumps,
    offsetAt(t) {
      if (samples.length === 0) return null;
      let low = 0;
      let high = samples.length - 1;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (samples[middle]!.t < t) low = middle + 1;
        else high = middle;
      }
      const before = samples[low - 1];
      return before && t - before.t <= samples[low]!.t - t ? before.offset : samples[low]!.offset;
    },
  };
}

/** The audio clock of a sender may lose 90 ms in its first second, so nothing is measured before this. */
const SETTLES_MS = 3000;

/**
 * When symbol 0 of a melody left its sender, by the sender's clock at time `t`, which is when the
 * sound was sent. A sender that reloaded has several melodies; the latest one begun by then counts.
 * Null without a clock to go by.
 */
export function melodyStartOf(
  events: readonly RigEvent[],
): (person: PersonNo, t: number) => number | null {
  const starts = startsOf(events);
  const clocks = new Map(starts.map((s) => [s.who, audioClock(events, s.who)]));
  return (person, t) => {
    const own = starts.filter((s) => s.person === person);
    const start = own.filter((s) => s.t <= t).pop() ?? own[0];
    const offset = start && clocks.get(start.who)!.offsetAt(t);
    return offset === undefined || offset === null ? null : offset + start!.ctx * 1000;
  };
}

const startsOf = (events: readonly RigEvent[]): MelodyStartEvent[] =>
  events.flatMap((e) => (e.k === 'melody-start' ? [e] : [])).sort((a, b) => a.t - b.t);

/** Whether a sound of this sender had begun less than 3 s before `t`. */
export function settling(events: readonly RigEvent[], who: string): (t: number) => boolean {
  const starts = startsOf(events).filter((s) => s.who === who);
  return (t) => starts.some((s) => t >= s.t && t < s.t + SETTLES_MS);
}

/** The step without the first 3 s of the sender's first sound; null when nothing of it is left. */
export function settledStep(events: readonly RigEvent[], who: string, step: StepMark): StepMark | null {
  const first = startsOf(events).find((s) => s.who === who);
  const start = Math.max(step.start, first ? first.t + SETTLES_MS : step.start);
  return start < step.end ? { ...step, start } : null;
}
