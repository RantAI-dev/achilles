/** Is the second server worse than the reference? The limits are fixed before the first run. */
import { DELAY_MAX_MS } from '../signal/melody';
import type { StepName } from '../types';
import { median } from './median';

export type Metric =
  | 'frozenMs'
  | 'filledPercent'
  | 'goneMs'
  /** Judged on the steps that limit `goneMs`, with the same number: distortion is no free way out of it. */
  | 'stretchedMs'
  | 'backToTopMs'
  | 'backToPictureMs'
  | 'backToSoundMs'
  | 'lipSyncMs'
  | 'lipSyncBackMs';

/** How much more (worse) the second server may be. Lip sync: how much further from zero. */
type Limits = Partial<Record<Metric, number>>;

const RATE: Limits = {
  frozenMs: 4000,
  filledPercent: 2,
  goneMs: 1000,
  stretchedMs: 1000,
  backToTopMs: 5000,
  lipSyncMs: 40,
  lipSyncBackMs: 40,
};
const JITTER: Limits = { frozenMs: 2000, filledPercent: 1, goneMs: 500, stretchedMs: 500, lipSyncMs: 40 };

export const LIMITS: Record<StepName, Limits> = {
  clean: { lipSyncMs: 40 },
  rate400: RATE,
  rate600: RATE,
  loss10: { frozenMs: 1000, filledPercent: 1, goneMs: 500, stretchedMs: 500, lipSyncMs: 40 },
  jitter: JITTER,
  bunched: JITTER,
  cut: { backToPictureMs: 2000, backToSoundMs: 2000, lipSyncMs: 40 },
  tcponly: { lipSyncMs: 40 },
  // Only measured, never judged.
  jitter40: {},
  bunched40: {},
};

/** The frozen time of a rate step is limited per 40 s. */
const RATE_WINDOW_MS = 40_000;
const PAIRS = 5;

const isLipSync = (metric: Metric): boolean => metric === 'lipSyncMs' || metric === 'lipSyncBackMs';

export const isRateStep = (step: StepName): boolean => step === 'rate400' || step === 'rate600';

/** How much more the second server may be; undefined where a number is shown and not judged. */
export function limitOf(step: StepName, metric: Metric, slowLink: boolean): number | undefined {
  // While the link is slower than what is sent, lip sync of the streams on it differs between two
  // runs of one server by more than the limit. It is judged once the picture is back.
  if (slowLink && metric === 'lipSyncMs' && isRateStep(step)) return undefined;
  return LIMITS[step][metric];
}
const PAIRS_INSIDE = 4 / 5;

/**
 * One person and step on two servers. Null: the server gave no value ("never", no sound, no join),
 * which counts as the worst. Undefined: the instrument gave none, so the pair is left out. So is one
 * with null on both sides: two servers that never came back were not equally fast.
 */
export interface Pair {
  reference: number | null | undefined;
  candidate: number | null | undefined;
}

/** Neither server gave a value, so the pair can not tell them apart. */
export const neverOnBoth = ({ reference, candidate }: Pair): boolean => reference === null && candidate === null;

export interface Verdict {
  outcome: 'not-worse' | 'worse' | 'can-not-tell';
  limit: number;
  /** Candidate minus reference of every usable pair. */
  differences: number[];
  median: number | null;
  /** Largest single difference between two runs of the reference. */
  noise: number | null;
}

function worstValue(metric: Metric, windowMs: number): number {
  if (metric === 'filledPercent') return 100;
  return isLipSync(metric) ? DELAY_MAX_MS : windowMs;
}

function differences(metric: Metric, pairs: readonly Pair[], windowMs: number): number[] {
  const value = (v: number | null): number => {
    if (v === null) return worstValue(metric, windowMs);
    return isLipSync(metric) ? Math.abs(v) : v;
  };
  return pairs.filter((pair) => !neverOnBoth(pair)).flatMap(({ reference, candidate }) =>
    reference === undefined || candidate === undefined ? [] : [value(candidate) - value(reference)],
  );
}

/**
 * `windowMs` is the length of the measured window: the step, or for a "back to" number the clean
 * step after it. `noisePairs` are reference against reference of the same session.
 */
export function judge(
  step: StepName,
  metric: Metric,
  pairs: readonly Pair[],
  noisePairs: readonly Pair[],
  windowMs: number,
): Verdict {
  let limit = LIMITS[step][metric];
  if (limit === undefined) throw new Error(`no limit for ${metric} on ${step}`);
  if (metric === 'frozenMs' && isRateStep(step)) {
    limit *= windowMs / RATE_WINDOW_MS;
  }
  const all = differences(metric, pairs, windowMs);
  // NaN is a fault of the instrument. The pair is left out, and the row can no longer pass.
  const values = all.filter((d) => !Number.isNaN(d));
  const broken = values.length < all.length;
  const control = differences(metric, noisePairs, windowMs).map(Math.abs);
  const noise = control.length && !control.some(Number.isNaN) ? Math.max(...control) : null;
  const middle = median(values) ?? null;
  const result = { limit, differences: values, median: middle, noise };
  if (middle === null || values.length < PAIRS) return { outcome: 'can-not-tell', ...result };
  // Where two runs of the reference differ by more than the limit, one pair outside it is no accident
  // to look past: only a row with its whole range inside can be told from one that is worse.
  const loose = isLipSync(metric) && (noise === null || noise > limit);
  const wanted = loose ? values.length : Math.ceil(values.length * PAIRS_INSIDE);
  const inside = values.filter((d) => d <= limit).length;
  if (!broken && middle <= limit && inside >= wanted) {
    return { outcome: 'not-worse', ...result };
  }
  const worse = middle > limit && noise !== null && middle > noise;
  return { outcome: worse ? 'worse' : 'can-not-tell', ...result };
}
