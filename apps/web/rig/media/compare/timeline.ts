/** Which steps one run drives, for how long, and which are given up when time is short. */
import { JOIN_SETTLE_MS } from '../metrics/lipsync.ts';
import type { ProbeShape, StepName } from '../types.ts';

export type FaultStep = Exclude<StepName, 'clean' | ProbeShape>;

/** Most wanted first. A time limit takes steps away from the end. */
export const STEP_ORDER: readonly FaultStep[] = ['rate400', 'rate600', 'jitter', 'loss10', 'cut', 'bunched', 'tcponly'];

/**
 * Seconds under the fault and clean after it. `tcponly` lasts for its whole case. After a slow link
 * the way back to the top layer is long, and 20 s of lip sync are read from there.
 */
const SECONDS: Record<FaultStep, readonly [fault: number, after: number]> = {
  rate400: [40, 70],
  rate600: [40, 70],
  jitter: [25, 15],
  loss10: [25, 15],
  cut: [20, 30],
  bunched: [25, 15],
  tcponly: [40, 0],
};
/**
 * 40 s of lip sync are left once the join has settled. A step counts when at most a tenth of its
 * seconds have a jump of an audio clock. Of 20 s that is two, and a busy machine makes more.
 */
const LEAD_IN_SECONDS = JOIN_SETTLE_MS / 1000 + 40;
/** Starting a stack, joining and taking it down again. */
export const OVERHEAD_SECONDS = 40;

export interface TimelinePart {
  /** Unique within the timeline. */
  label: string;
  step: StepName;
  seconds: number;
}

export function timelineOf(steps: readonly FaultStep[]): TimelinePart[] {
  const parts: TimelinePart[] = [{ label: 'clean', step: 'clean', seconds: LEAD_IN_SECONDS }];
  for (const step of steps) {
    const [fault, after] = SECONDS[step];
    parts.push({ label: step, step, seconds: fault });
    if (after) parts.push({ label: `clean after ${step}`, step: 'clean', seconds: after });
  }
  return parts;
}

/** `"loss10 rate400"` or `"rate400,loss10"`, returned in the order of `STEP_ORDER`. */
export function parseSteps(text: string): FaultStep[] {
  const names = text.split(/[\s,]+/).filter(Boolean);
  if (names.length === 0) throw new Error('--steps names no step');
  for (const name of names) {
    if (!(STEP_ORDER as readonly string[]).includes(name)) {
      throw new Error(`unknown step "${name}", the steps are ${STEP_ORDER.join(' ')}`);
    }
  }
  return STEP_ORDER.filter((step) => names.includes(step));
}

/** Minutes that `pairs` pairs take; the two stacks of a pair run at the same time. */
export function minutesOf(steps: readonly FaultStep[], pairs: number): number {
  const seconds = timelineOf(steps).reduce((sum, part) => sum + part.seconds, 0);
  return (pairs * (seconds + OVERHEAD_SECONDS)) / 60;
}

/** Gives up steps from the end until the wanted pairs fit. Pairs are never given up. */
export function fitSteps(
  steps: readonly FaultStep[],
  pairs: number,
  minutes: number,
): { kept: FaultStep[]; dropped: FaultStep[] } {
  let count = steps.length;
  while (count > 0 && minutesOf(steps.slice(0, count), pairs) > minutes) count--;
  if (count === 0) {
    const least = Math.ceil(minutesOf(steps.slice(0, 1), pairs));
    throw new Error(`${pairs} pairs with ${steps[0]} alone take ${least} minutes, more than the ${minutes} given`);
  }
  return { kept: steps.slice(0, count), dropped: steps.slice(count) };
}
