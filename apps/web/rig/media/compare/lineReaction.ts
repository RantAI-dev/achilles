/**
 * Whether the server reacted during a step that narrows the line of the shaped person, observed
 * only from the viewer's inbound camera stats and what the sender painted. Information only: it
 * changes no limit, no exit code and voids nothing.
 */
import { isRateStep } from '../metrics/verdict.ts';
import { inboundOf } from '../metrics/watch.ts';
import type { PaintedEvent, RigEvent, StatsEvent, StepMark } from '../types.ts';
import type { PairKind, SideName } from './schedule.ts';
import type { PairRecord } from './session.ts';
import type { TimelinePart } from './timeline.ts';

/** Smallest layer height the client publishes for both small (360p) and product (720p) cameras. */
export const LOWEST_LAYER_HEIGHT = 180;
/** Largest allowed gap in positive-height rows before a step is treated as missing rows. */
const MAX_GAP_MS = 3000;
const BEFORE_FPS_WINDOW_MS = 10_000;

export type ReactionKind =
  | 'smaller'
  | 'paused'
  | 'no-reaction'
  | 'already-lowest'
  | 'no-rows'
  | 'rows-missing'
  | 'resubscribed'
  | 'step-not-reached';

export interface LineReaction {
  /** `label` of the timeline part. */
  label: string;
  viewer: string;
  from: string;
  kind: ReactionKind;
  /** Milliseconds from the start of the step to the first observed reaction. */
  afterMs?: number;
  /** Greatest positive frame height seen before the drop (or before and in the step). */
  heightBefore?: number;
  /** Lowest positive frame height observed during the step. */
  lowestHeight?: number;
  /** Decoded pictures per second just before and during the step, when counters allow it. */
  beforeFps?: number;
  duringFps?: number;
  /** True when rows existed during the step but none had a positive height before it. */
  beforeMissing?: boolean;
}

const positiveHeight = (height: number | undefined): number | null =>
  typeof height === 'number' && height > 0 ? height : null;

const seconds = (ms: number): string => (ms / 1000).toFixed(1);

function coversStep(positiveRows: readonly StatsEvent[], start: number, end: number): boolean {
  if (positiveRows.length === 0) return false;
  if (positiveRows[0]!.t - start > MAX_GAP_MS) return false;
  for (let i = 1; i < positiveRows.length; i++) {
    if (positiveRows[i]!.t - positiveRows[i - 1]!.t > MAX_GAP_MS) return false;
  }
  return end - positiveRows[positiveRows.length - 1]!.t <= MAX_GAP_MS;
}

function hasResubscribed(rows: readonly StatsEvent[], start: number, end: number): boolean {
  const prevBefore = rows.filter((r) => r.t < start && r.framesDecoded !== undefined).at(-1);
  const seq = [...(prevBefore ? [prevBefore] : []), ...rows.filter((r) => r.t >= start && r.t < end && r.framesDecoded !== undefined)];
  for (let i = 1; i < seq.length; i++) {
    if (seq[i]!.framesDecoded! < seq[i - 1]!.framesDecoded!) return true;
  }
  return false;
}

function fpsOf(rows: readonly StatsEvent[]): number | null {
  let frames = 0;
  let ms = 0;
  for (let i = 1; i < rows.length; i++) {
    const [prev, curr] = [rows[i - 1]!, rows[i]!];
    if (prev.framesDecoded === undefined || curr.framesDecoded === undefined) continue;
    if (curr.framesDecoded < prev.framesDecoded || curr.t <= prev.t) continue;
    frames += curr.framesDecoded - prev.framesDecoded;
    ms += curr.t - prev.t;
  }
  return ms > 0 ? (frames * 1000) / ms : null;
}

function isQuiet(prev: StatsEvent, curr: StatsEvent): boolean {
  if (prev.framesDecoded === undefined || curr.framesDecoded === undefined) return false;
  if (curr.framesDecoded !== prev.framesDecoded) return false;
  // Rising packet or loss counters mean media is still arriving or dropping, not paused.
  if (prev.packets !== undefined && curr.packets !== undefined && curr.packets !== prev.packets) return false;
  if (prev.packetsLost !== undefined && curr.packetsLost !== undefined && curr.packetsLost !== prev.packetsLost) return false;
  return true;
}

function firstPauseMs(during: readonly StatsEvent[], painted: readonly PaintedEvent[], start: number): number | undefined {
  for (let i = 1; i < during.length; i++) {
    const prev = during[i - 1]!;
    const curr = during[i]!;
    if (isQuiet(prev, curr) && painted.some((p) => p.t > prev.t && p.t <= curr.t)) {
      return curr.t - start;
    }
  }
  return undefined;
}

function observeOne(
  events: readonly RigEvent[],
  viewer: string,
  from: string,
  mark: StepMark | undefined,
  label: string,
  lowestLayerHeight: number,
): LineReaction {
  if (!mark) return { label, viewer, from, kind: 'step-not-reached' };
  const rows = inboundOf(events, { viewer, from, source: 'camera' });
  const beforeRows = rows.filter((r) => r.t < mark.start);
  const beforeHeights = beforeRows.flatMap((r) => {
    const h = positiveHeight(r.frameHeight);
    return h === null ? [] : [h];
  });
  const maxBefore = beforeHeights.length ? Math.max(...beforeHeights) : null;
  const during = rows.filter((r) => r.t >= mark.start && r.t < mark.end);
  if (during.length === 0) return { label, viewer, from, kind: 'no-rows' };
  if (hasResubscribed(rows, mark.start, mark.end)) return { label, viewer, from, kind: 'resubscribed' };

  const positiveRows = during.filter((r) => positiveHeight(r.frameHeight) !== null);
  const lowestHeight = positiveRows.length
    ? Math.min(...positiveRows.map((r) => positiveHeight(r.frameHeight)!))
    : undefined;
  let peak = maxBefore;
  let smallerAt: number | undefined;
  let smallerFrom: number | undefined;
  for (const row of positiveRows) {
    const h = positiveHeight(row.frameHeight)!;
    if (peak !== null && h < peak && smallerAt === undefined) {
      smallerAt = row.t - mark.start;
      smallerFrom = peak;
    }
    if (peak === null || h > peak) peak = h;
  }
  const painted = events.filter(
    (e): e is PaintedEvent =>
      e.k === 'painted' && e.who === from && e.source === 'camera' && e.t >= mark.start && e.t <= mark.end,
  );
  const pausedAt = firstPauseMs(during, painted, mark.start);

  if (smallerAt !== undefined && (pausedAt === undefined || smallerAt <= pausedAt)) {
    return { label, viewer, from, kind: 'smaller', afterMs: smallerAt, heightBefore: smallerFrom!, lowestHeight: lowestHeight! };
  }
  if (pausedAt !== undefined) {
    return {
      label, viewer, from, kind: 'paused', afterMs: pausedAt,
      ...(maxBefore !== null ? { heightBefore: maxBefore } : {}),
      ...(lowestHeight !== undefined ? { lowestHeight } : {}),
    };
  }
  if (maxBefore === null) return { label, viewer, from, kind: 'no-rows', beforeMissing: true };
  if (!coversStep(positiveRows, mark.start, mark.end)) {
    return { label, viewer, from, kind: 'rows-missing', heightBefore: peak!, ...(lowestHeight !== undefined ? { lowestHeight } : {}) };
  }
  if (peak! <= lowestLayerHeight) {
    return { label, viewer, from, kind: 'already-lowest', heightBefore: peak!, ...(lowestHeight !== undefined ? { lowestHeight } : {}) };
  }
  const recentBefore = beforeRows.filter((r) => r.t >= mark.start - BEFORE_FPS_WINDOW_MS);
  const beforeFps = fpsOf(recentBefore) ?? fpsOf(beforeRows);
  const duringFps = fpsOf(during);
  return {
    label, viewer, from, kind: 'no-reaction', heightBefore: peak!,
    ...(lowestHeight !== undefined ? { lowestHeight } : {}),
    ...(beforeFps !== null && duringFps !== null ? { beforeFps, duringFps } : {}),
  };
}

/** One entry per rate step in `timeline` and per sender watched by `shaped`. */
export function lineReactions(
  events: readonly RigEvent[],
  shaped: string,
  senders: readonly string[],
  marks: readonly StepMark[],
  timeline: readonly TimelinePart[],
  lowestLayerHeight = LOWEST_LAYER_HEIGHT,
): LineReaction[] {
  return timeline.flatMap(({ label, step }, index) => {
    if (!isRateStep(step)) return [];
    const mark = marks[index];
    return senders.map((from) => observeOne(events, shaped, from, mark, label, lowestLayerHeight));
  });
}

export function formatReaction(entry: LineReaction): string {
  switch (entry.kind) {
    case 'smaller':
      return `smaller after ${seconds(entry.afterMs!)} s (${entry.heightBefore} to ${entry.lowestHeight})`;
    case 'paused':
      return `paused after ${seconds(entry.afterMs!)} s`;
    case 'no-reaction': {
      const rate = entry.beforeFps !== undefined && entry.duringFps !== undefined
        ? ` (${entry.beforeFps.toFixed(1)} to ${entry.duringFps.toFixed(1)} fps)`
        : '';
      return `no smaller picture, no pause${rate}`;
    }
    case 'already-lowest':
      return `already at lowest height (${entry.heightBefore})`;
    case 'no-rows':
      return entry.beforeMissing ? 'no rows before step' : 'no rows';
    case 'rows-missing':
      return 'rows missing';
    case 'resubscribed':
      return 'resubscribed';
    case 'step-not-reached':
      return 'step not reached';
  }
}

interface Style {
  table(head: readonly string[], body: readonly (readonly string[])[]): string[];
  pairName(kind: PairKind, no: number): string;
  sideName(kind: PairKind, side: SideName): string;
}

/** Section placed before the tables of numbers in `report.md`, for counted pairs on rate steps. */
export function reactionLines(
  pairs: readonly PairRecord[],
  timeline: readonly TimelinePart[],
  style: Style,
): string[] {
  const counted = pairs.filter((pair) => pair.voidBecause.length === 0);
  const rateParts = timeline.filter(({ step }) => isRateStep(step));
  if (counted.length === 0 || rateParts.length === 0) return [];

  const body: string[][] = [];
  const bySideStep = new Map<string, { side: string; label: string; kinds: ReactionKind[] }>();

  for (const { label } of rateParts) {
    for (const { slot, sides } of counted) {
      const pair = style.pairName(slot.kind, slot.no);
      for (const sideKey of ['a', 'b'] as const) {
        const side = style.sideName(slot.kind, sideKey);
        const entries = (sides[sideKey].result?.reaction ?? []).filter((one) => one.label === label);
        const key = `${label}\n${side}`;
        const group = bySideStep.get(key) ?? { side, label, kinds: [] };
        bySideStep.set(key, group);
        if (entries.length === 0) {
          body.push([pair, side, '-', label, 'no rows']);
          group.kinds.push('no-rows');
          continue;
        }
        for (const entry of entries) {
          body.push([pair, side, `${entry.viewer} sees ${entry.from}`, label, formatReaction(entry)]);
          group.kinds.push(entry.kind);
        }
      }
    }
  }

  const warnings = [...bySideStep.values()]
    .filter(({ kinds }) => kinds.length > 0 && kinds.every((k) => k === 'no-reaction'))
    .map(({ side, label }) => `The ${side} showed no smaller picture and no pause in any run of ${label}, so its other numbers for that step mean little.`);

  return [
    '## Did the server react to the slow line',
    '',
    "Information only: it changes no limit, no exit code and voids nothing. From the viewer's inbound camera stats and what the sender painted.",
    '',
    ...(warnings.length ? [...warnings, ''] : []),
    ...style.table(['pair', 'side', 'viewer', 'step', 'reaction'], body),
  ];
}
