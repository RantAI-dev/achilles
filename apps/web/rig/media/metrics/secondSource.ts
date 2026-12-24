/**
 * What the browser counted itself, next to the gaps in the melody. It is a mark and decides nothing: a
 * server that drops sound and numbers the packets anew is seen by the melody alone.
 */
import type { StatsEvent } from '../types';
import type { Span } from './gaps';
import { AFTER_MS, BEFORE_MS } from './pauses';

export type SecondSource = 'agrees' | 'disagrees' | 'no-counters';

/** How much more than the browser filled in may be gone, per gap: a tone at each end of it. */
const TOLERANCE_MS = 120;
/** The counters come once a second, so gaps this close to each other share their rows. */
const SHARED_MS = 1500;
/** `getStats` counts the samples of the decoder, which are always 48 kHz here. */
const SAMPLES_PER_MS = 48;

/** All filled-in sound around `[from, to]`, silent or not; null when the browser does not count it. */
function filledMs(rows: readonly StatsEvent[], { from, to }: Span): number | null {
  const first = Math.max(0, rows.filter((r) => r.t <= from - BEFORE_MS).length - 1);
  const after = rows.findIndex((r) => r.t >= to + AFTER_MS);
  const around = rows.slice(first, after < 0 ? rows.length : after + 1);
  let samples = 0;
  for (let i = 1; i < around.length; i++) {
    const [before, now] = [around[i - 1]!.concealedSamples, around[i]!.concealedSamples];
    if (before === undefined || now === undefined) return null;
    // A counter that went down belongs to a new receiver, which began at zero.
    samples += now < before ? now : now - before;
  }
  return samples / SAMPLES_PER_MS;
}

/** `gaps` in order, each with what is left of it. */
export function secondSource(rows: readonly StatsEvent[], gaps: readonly (Span & { leftMs: number })[]): SecondSource {
  if (!rows.some((r) => r.concealedSamples !== undefined)) return 'no-counters';
  const groups: (Span & { overMs: number })[] = [];
  for (const { from, to, leftMs } of gaps) {
    const last = groups[groups.length - 1];
    const overMs = Math.max(0, leftMs - TOLERANCE_MS);
    if (last && from - last.to < SHARED_MS) Object.assign(last, { to, overMs: last.overMs + overMs });
    else groups.push({ from, to, overMs });
  }
  let result: SecondSource = 'agrees';
  for (const group of groups) {
    const filled = filledMs(rows, group);
    if (filled === null) return 'no-counters';
    if (group.overMs > filled) result = 'disagrees';
  }
  return result;
}
