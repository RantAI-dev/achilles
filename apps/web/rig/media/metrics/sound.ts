/** What a viewer heard of one audio track. */
import type { RigEvent, StatsEvent, StepMark } from '../types';
import { melodyStartOf, settledStep } from './clock';
import { gapsWithin, longest, type Span, sum } from './gaps';
import { heardSpans, toneGrid } from './melodyTrack';
import { inboundOf, personOf, type Recovery, tonesOf, type Watched } from './watch';

const GAP_MS = 120;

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

/** Finding the sound of a whole run takes a while, and every step asks for it. */
const found = new WeakMap<readonly RigEvent[], Map<string, Span[] | null>>();

/** Null when the sender never started a melody, so there is nothing to compare with. */
function spansOf(events: readonly RigEvent[], watch: Watched): Span[] | null {
  const key = `${watch.viewer} ${watch.from} ${watch.source}`;
  let known = found.get(events);
  if (!known) found.set(events, (known = new Map()));
  let spans = known.get(key);
  if (spans === undefined) known.set(key, (spans = findSpans(events, watch)));
  return spans;
}

function findSpans(events: readonly RigEvent[], watch: Watched): Span[] | null {
  const person = personOf(events, watch);
  if (person === undefined) return null;
  const grid = toneGrid(tonesOf(events, watch));
  return grid ? heardSpans(grid, person, melodyStartOf(events)) : [];
}

export function soundGone(
  events: readonly RigEvent[],
  watch: Watched,
  step: StepMark,
): { goneMs: number; longestGapMs: number } | null {
  const spans = spansOf(events, watch);
  const settled = settledStep(events, watch.from, step);
  if (!spans || !settled) return null;
  const parts = gapsWithin(spans, settled.start, settled.end, (ms) => ms >= GAP_MS);
  return { goneMs: sum(parts), longestGapMs: longest(parts) };
}

/** `after` is the clean step that follows the fault: its start is when the network is clean. */
export function backToSound(events: readonly RigEvent[], watch: Watched, after: StepMark): Recovery | null {
  const spans = spansOf(events, watch);
  if (!spans) return null;
  const first = spans.find((s) => s.to > after.start && s.from < after.end);
  return first
    ? { ms: Math.max(0, first.from - after.start), never: false }
    : { ms: after.end - after.start, never: true };
}
