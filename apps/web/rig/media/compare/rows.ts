/** One row per part of the timeline, watched track and metric, out of the pairs that count. */
import { isRateStep, judge, LIMITS, limitOf, type Metric, type Pair, type Verdict } from '../metrics/verdict.ts';
import { DELAY_MAX_MS } from '../signal/melody.ts';
import type { StepName } from '../types.ts';
import type { PairRecord } from './session.ts';
import type { TimelinePart } from './timeline.ts';

export interface PairValue {
  kind: 'main' | 'noise';
  no: number;
  /** Null: never. Absent: not measured. */
  reference?: number | null;
  candidate?: number | null;
}

export interface Row {
  label: string;
  step: StepName;
  who: string;
  metric: Metric;
  slowLink: boolean;
  values: PairValue[];
  /** Medians over the main pairs; null when most of them were "never", absent when none measured. */
  referenceMedian?: number | null;
  candidateMedian?: number | null;
  /** Median of candidate minus reference of the main pairs, null when no pair gave both. */
  difference?: number | null;
  /** Set when the candidate is far enough off to be looked at, which is no verdict. */
  lookAtThis?: { reference: number; candidate: number };
  /** Absent where the plan sets no limit. */
  verdict?: Verdict;
}

/** These are measured in the clean part after the fault, and belong to the fault. */
const AFTER_THE_FAULT: readonly Metric[] = ['backToTopMs', 'backToPictureMs', 'backToSoundMs', 'lipSyncBackMs'];

function median(values: readonly (number | null | undefined)[]): number | null | undefined {
  const sorted = values
    .flatMap((v) => (v === undefined ? [] : [v ?? Number.POSITIVE_INFINITY]))
    .sort((a, b) => a - b);
  if (sorted.length === 0) return undefined;
  const half = sorted.length >> 1;
  const middle = sorted.length % 2 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2;
  return Number.isFinite(middle) ? middle : null;
}

/** Median distance from zero of both sides, when the candidate's is more than twice the reference's. */
function farOff(values: readonly PairValue[]): Row['lookAtThis'] {
  const both = values.filter((v) => v.kind === 'main' && v.reference !== undefined && v.candidate !== undefined);
  const distance = (v: number | null | undefined) => (v === null ? DELAY_MAX_MS : Math.abs(v!));
  const reference = median(both.map((v) => distance(v.reference)));
  const candidate = median(both.map((v) => distance(v.candidate)));
  if (typeof reference !== 'number' || typeof candidate !== 'number') return undefined;
  return candidate > 2 * reference ? { reference, candidate } : undefined;
}

/** For a number that is shown side by side and has no limit. */
function plainDifference(values: readonly PairValue[]): number | null {
  const both = values.filter((v) => v.kind === 'main' && typeof v.reference === 'number' && typeof v.candidate === 'number');
  return median(both.map((v) => v.candidate! - v.reference!)) ?? null;
}

export function rowsOf(pairs: readonly PairRecord[], timeline: readonly TimelinePart[]): Row[] {
  const counted = pairs.filter((pair) => pair.voidBecause.length === 0);
  const keys = new Map<string, { label: string; who: string; metric: Metric; slowLink: boolean }>();
  for (const pair of counted) {
    for (const side of [pair.sides.a, pair.sides.b]) {
      for (const { label, who, metric, slowLink = false } of side.result!.values) {
        keys.set(`${label}\n${who}\n${metric}`, { label, who, metric, slowLink });
      }
    }
  }
  const at = (label: string) => timeline.findIndex((part) => part.label === label);
  const order = [...keys.values()].sort(
    (a, b) => at(a.label) - at(b.label) || a.who.localeCompare(b.who) || a.metric.localeCompare(b.metric),
  );
  return order.map(({ label, who, metric, slowLink }) => {
    const index = at(label);
    const part = timeline[index];
    if (!part) throw new Error(`a value names the part "${label}", which the timeline does not have`);
    const read = (side: PairRecord['sides']['a']) =>
      side.result!.values.find((v) => v.label === label && v.who === who && v.metric === metric)?.value;
    const values = counted.map((pair): PairValue => ({
      kind: pair.slot.kind,
      no: pair.slot.no,
      reference: read(pair.sides.a),
      candidate: read(pair.sides.b),
    }));
    const main = values.filter((v) => v.kind === 'main');
    const row: Row = {
      label, step: part.step, who, metric, slowLink, values,
      referenceMedian: median(main.map((v) => v.reference)),
      candidateMedian: median(main.map((v) => v.candidate)),
    };
    if (slowLink && metric === 'lipSyncMs' && isRateStep(part.step)) row.lookAtThis = farOff(values);
    if (metric === 'stretchedMs') row.difference = plainDifference(values);
    if (LIMITS[part.step][metric] !== undefined) {
      const windowPart = AFTER_THE_FAULT.includes(metric) ? (timeline[index + 1] ?? part) : part;
      const asPairs = (kind: PairValue['kind']): Pair[] =>
        values.filter((v) => v.kind === kind).map(({ reference, candidate }) => ({ reference, candidate }));
      const verdict = judge(part.step, metric, asPairs('main'), asPairs('noise'), windowPart.seconds * 1000);
      row.difference = verdict.median;
      if (limitOf(part.step, metric, slowLink) !== undefined) row.verdict = verdict;
    }
    return row;
  });
}
