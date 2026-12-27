/** Pauses of the sound device of a viewer: the machine's fault, and no sound that a server lost. */
import type { RigEvent, StatsEvent } from '../types';
import { audioClock } from './clock';
import type { Span } from './gaps';

/** A counter is ahead of the ear by the buffers of the page, and the ear reports once a second. */
export const BEFORE_MS = 100;
export const AFTER_MS = 300;
/** The page reads the counters once a second. A longer hole means there was no receiver to read. */
const MAX_BETWEEN_ROWS_MS = 2500;
/**
 * The clock shows only a part of a pause, because it catches up within the second. In recorded runs a
 * pause was up to 7 times its jump. A gap longer than this many jumps has another reason as well.
 */
const LONGEST_IN_JUMPS = 10;

export interface Pause extends Span {
  /** How far the clock jumped, without sign. */
  jumpMs: number;
}

/**
 * When the device of `who` may have paused; `to` is when the jump was logged. The clock of a page is the
 * smallest lead of a whole second, so a pause shows in the sample after the second it was in. The ear
 * puts its own time right just as late, so a gap from the pause lies in the two seconds before the jump.
 */
export function pausesOf(events: readonly RigEvent[], who: string): Pause[] {
  return audioClock(events, who).jumps.map(({ t, before, ms }) => ({ from: before, to: t, jumpMs: Math.abs(ms) }));
}

/** The rows of one receiver around a gap, from the last one before it to the first one after it. */
export function rowsAround(rows: readonly StatsEvent[], gap: Span): StatsEvent[] | null {
  const first = rows.filter((r) => r.t <= gap.from - BEFORE_MS).length - 1;
  const last = rows.findIndex((r) => r.t >= gap.to + AFTER_MS);
  return first < 0 || last < 0 ? null : rows.slice(first, last + 1);
}

const COUNTERS = ['totalSamplesReceived', 'concealedSamples', 'packets'] as const;

/** Whether one receiver was there all the time and says that it filled nothing in. */
function filledNothing(rows: readonly StatsEvent[]): boolean {
  for (let i = 1; i < rows.length; i++) {
    const [before, now] = [rows[i - 1]!, rows[i]!];
    if (now.t - before.t > MAX_BETWEEN_ROWS_MS) return false;
    // A counter that fell belongs to a new receiver, which a server may have caused.
    if (COUNTERS.some((name) => now[name] === undefined || before[name] === undefined || now[name] < before[name])) return false;
  }
  return rows.length > 1 && rows[0]!.concealedSamples === rows[rows.length - 1]!.concealedSamples;
}

/**
 * Whether a gap in the melody is a pause of the viewer's device. Only a jump of its clock proves one:
 * a gap, or a receiver that played less than the time that passed, may be the doing of a server.
 */
export function isPause(gap: Span, pauses: readonly Pause[], rows: readonly StatsEvent[]): boolean {
  const longEnough = (jumpMs: number): boolean => gap.to - gap.from <= LONGEST_IN_JUMPS * jumpMs;
  if (!pauses.some((pause) => pause.to >= gap.from && pause.from <= gap.to && longEnough(pause.jumpMs))) return false;
  const around = rowsAround(rows, gap);
  return around !== null && filledNothing(around);
}
