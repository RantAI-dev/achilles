/** What a viewer heard of one audio track. */
import type { RigEvent, StatsEvent, StepMark } from '../types';
import { melodyStartOf, settledStep } from './clock';
import { covered, longest, longGaps, type Span, sum } from './gaps';
import { heardSpans, toneGrid } from './melodyTrack';
import { isPause, pausesOf } from './pauses';
import { type SecondSource, secondSource } from './secondSource';
import { type StretchedTone, stretchedTones } from './stretched';
import { inboundOf, personOf, type Recovery, tonesOf, type Watched } from './watch';

const GAP_MS = 120;
/** With pauses in more of the seconds than this there is no value, as for lip sync. */
const MAX_PAUSED_SHARE = 0.1;

/** `no-fields` means the browser can not tell; the other two mean that no sound arrived. */
export type FilledIn =
  | { percent: number }
  | { percent: null; reason: 'no-rows' | 'no-fields' | 'no-samples' };

const complete = (row: StatsEvent): boolean =>
  row.concealedSamples !== undefined &&
  row.silentConcealedSamples !== undefined &&
  row.totalSamplesReceived !== undefined;

/** Concealed minus silently concealed samples, as percent of all samples of the step. */
export function filledIn(events: readonly RigEvent[], watch: Watched, step: StepMark): FilledIn {
  const rows = inboundOf(events, watch).filter((r) => r.t <= step.end);
  let baseline = 0;
  while (baseline + 1 < rows.length && rows[baseline + 1]!.t <= step.start) baseline++;
  const used = rows.slice(baseline);
  if (used.length < 2) return { percent: null, reason: 'no-rows' };
  if (!used.every(complete)) return { percent: null, reason: 'no-fields' };
  let total = 0;
  let filled = 0;
  for (let i = 1; i < used.length; i++) {
    const now = used[i]!;
    // Counters that went down belong to a new receiver, which began at zero.
    const reset = now.totalSamplesReceived! < used[i - 1]!.totalSamplesReceived!;
    const before = reset ? null : used[i - 1]!;
    total += now.totalSamplesReceived! - (before?.totalSamplesReceived ?? 0);
    filled +=
      now.concealedSamples! -
      (before?.concealedSamples ?? 0) -
      (now.silentConcealedSamples! - (before?.silentConcealedSamples ?? 0));
  }
  if (total <= 0) return { percent: null, reason: 'no-samples' };
  return { percent: (Math.max(0, filled) * 100) / total };
}

interface Melody {
  /** Where one delay explains what was heard. */
  spans: Span[];
  /** What was heard in the gaps between them, slower or faster than it was sent. */
  stretched: StretchedTone[];
}

/** Finding the sound of a whole run takes a while, and every step asks for it. */
const found = new WeakMap<readonly RigEvent[], Map<string, Melody | null>>();

/** Null when the sender never started a melody, so there is nothing to compare with. */
function melodyOf(events: readonly RigEvent[], watch: Watched): Melody | null {
  const key = `${watch.viewer} ${watch.from} ${watch.source}`;
  let known = found.get(events);
  if (!known) found.set(events, (known = new Map()));
  let melody = known.get(key);
  if (melody === undefined) known.set(key, (melody = findMelody(events, watch)));
  return melody;
}

function findMelody(events: readonly RigEvent[], watch: Watched): Melody | null {
  const person = personOf(events, watch);
  if (person === undefined) return null;
  const grid = toneGrid(tonesOf(events, watch));
  if (!grid) return { spans: [], stretched: [] };
  const startOf = melodyStartOf(events);
  const spans = heardSpans(grid, person, startOf);
  return { spans, stretched: stretchedTones(grid, person, startOf, spans, GAP_MS) };
}

export interface SoundGone {
  /** The gaps of 120 ms or more, without what was heard in them slower or faster. */
  goneMs: number;
  longestGapMs: number;
  /** How far the tones heard in those gaps were from their length, summed without sign. */
  stretchedMs: number;
  /** Taken out of the gaps because the viewer's sound device paused there. */
  pausedMs: number;
  /** The device paused so often that the rest says nothing about the sound. */
  unsteady: boolean;
  /** Whether the browser's own count of filled-in sound explains what is gone. Changes no outcome. */
  sources: SecondSource;
}

export function soundGone(events: readonly RigEvent[], watch: Watched, step: StepMark): SoundGone | null {
  const melody = melodyOf(events, watch);
  const settled = settledStep(events, watch.from, step);
  if (!melody || !settled) return null;
  const { spans, stretched } = melody;
  const { start, end } = settled;
  // A gap stays one by its whole length: what is left of it is gone, however short.
  const gaps = longGaps(spans, start, end, (ms) => ms >= GAP_MS);
  const pauses = pausesOf(events, watch.viewer);
  const rows = inboundOf(events, watch);
  const left: number[] = [];
  const paused: number[] = [];
  const unexplained: (Span & { leftMs: number })[] = [];
  for (const gap of gaps) {
    const [from, to] = [Math.max(gap.from, start), Math.min(gap.to, end)];
    const ms = to - from - covered(stretched, from, to);
    if (isPause(gap, pauses, rows)) paused.push(ms);
    else {
      left.push(ms);
      // The counters know nothing of the border of a step, so they are held against the whole gap.
      unexplained.push({ ...gap, leftMs: gap.to - gap.from - covered(stretched, gap.from, gap.to) });
    }
  }
  const seconds = new Set(
    pauses.flatMap(({ to }) => (to >= start && to < end ? [Math.floor((to - start) / 1000)] : [])),
  );
  const inGaps = stretched.filter(
    (tone) => tone.from >= start && tone.from < end && gaps.some((gap) => tone.to > gap.from && tone.from < gap.to),
  );
  return {
    goneMs: sum(left),
    longestGapMs: longest(left),
    stretchedMs: sum(inGaps.map(({ offMs }) => offMs)),
    pausedMs: sum(paused),
    unsteady: seconds.size / Math.ceil((end - start) / 1000) > MAX_PAUSED_SHARE,
    sources: secondSource(rows, unexplained),
  };
}

/** `after` is the clean step that follows the fault: its start is when the network is clean. */
export function backToSound(events: readonly RigEvent[], watch: Watched, after: StepMark): Recovery | null {
  const melody = melodyOf(events, watch);
  if (!melody) return null;
  const first = melody.spans.find((s) => s.to > after.start && s.from < after.end);
  return first
    ? { ms: Math.max(0, first.from - after.start), never: false }
    : { ms: after.end - after.start, never: true };
}
