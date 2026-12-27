/**
 * Whether a run may be thrown away. Only faults of the instrument count: a join that fails or a layer
 * that never returns is a result.
 */
import { BURST_BYTES, EXPECTED_LOSS, LINK_RATE, lossShare } from '../stack/shape';
import { audioClock } from './clock';
import { gapsWithin, longest } from './gaps';
import type { RigEvent, Source, StepMark, StepName, TcCounters } from '../types';

const MIN_PAINTED = 0.9;
/** A hole of this length in the painting would be counted as frozen time of the server. */
const MAX_UNPAINTED_MS = 500;
const MAX_CPU_LIMITED = 0.05;
const MAX_STALL_MS = 200;
const MAX_THROTTLED = 0.05;
/** The steps whose loss is drawn at random. `cut` is total, and a rate step drops what does not fit. */
const RANDOM: readonly StepName[] = ['loss10', 'jitter', 'bunched'];
const LOSS_TOLERANCE = 0.03;
/** Few packets stray further from the set share by chance: this many standard deviations are allowed. */
const LOSS_DEVIATIONS = 4;
/** When chance alone may move the lost share further than this, the loss could not be checked. */
const MAX_CHANCE = 0.1;
/** More than this times the set rate, and one burst, means that the link was not slow. */
const RATE_TOLERANCE = 1.1;

export interface ValidityInput {
  events: readonly RigEvent[];
  steps: readonly StepMark[];
  /** Every video that should have been painted, with its rate. */
  senders: readonly { who: string; source: Source; fps: number }[];
  /** Share of throttled periods (`nr_throttled`) per browser container. */
  throttledShare: Readonly<Record<string, number>>;
}

/**
 * `load`: the browsers of this side had too little CPU, which a server that takes too much of it can
 * bring about. `rig`: something else of the instrument broke, which no server can.
 */
export type ReasonKind = 'load' | 'rig';

export interface Reason {
  kind: ReasonKind;
  text: string;
}

export interface Validity {
  valid: boolean;
  reasons: Reason[];
}

/** What a direction of a random step lost, and how far chance may take that from the set share. Null on other steps. */
function randomLoss(step: StepName, counters: TcCounters) {
  if (!RANDOM.includes(step)) return null;
  const expected = EXPECTED_LOSS[step]!;
  const packets = counters.sentPackets + counters.droppedPackets;
  const chance = LOSS_DEVIATIONS * Math.sqrt((expected * (1 - expected)) / packets);
  return { expected, packets, lost: lossShare(counters), chance };
}

export interface UncheckedLoss {
  /** Index of the step in the run. */
  step: number;
  direction: 'up' | 'down';
  packets: number;
  /** Share of the packets; null when there were none. */
  lost: number | null;
}

/** Where too few packets came to tell whether the set loss was there. That voids nothing. */
export function uncheckedLoss(steps: readonly StepMark[]): UncheckedLoss[] {
  return steps.flatMap(({ step: name, shaped }, step) =>
    (['up', 'down'] as const).flatMap((direction) => {
      const loss = shaped ? randomLoss(name, shaped[direction]) : null;
      return loss && loss.chance > MAX_CHANCE ? [{ step, direction, packets: loss.packets, lost: loss.lost }] : [];
    }),
  );
}

function shapingFaults(step: StepMark): string[] {
  if (step.step === 'clean') return [];
  if (!step.shaped) return [`${step.step}: counters of the shaping were not read`];
  const reasons: string[] = [];
  for (const [direction, counters] of Object.entries(step.shaped) as [string, TcCounters][]) {
    const where = `${step.step} ${direction}`;
    if (counters.bypassedPackets > 0) reasons.push(`${where}: traffic went around the filter`);
    if (step.step === 'cut' && counters.sentPackets > 0) reasons.push(`${where}: ${counters.sentPackets} packets came through`);
    const rate = LINK_RATE[step.step];
    const seconds = (step.end - step.start) / 1000;
    if (rate !== undefined && counters.sentBytes > (rate / 8) * seconds * RATE_TOLERANCE + BURST_BYTES) {
      const seen = (counters.sentBytes * 8) / seconds / 1000;
      reasons.push(`${where}: ${seen.toFixed(0)} kbit/s came through instead of ${rate / 1000}`);
    }
    const loss = randomLoss(step.step, counters);
    // Nothing was sent, so nothing was shaped wrongly: a server that sends nothing has a bad result.
    if (!loss || loss.lost === null) continue;
    const { expected, lost, chance } = loss;
    if (Math.abs(lost - expected) > Math.max(LOSS_TOLERANCE, chance)) {
      reasons.push(`${where}: lost ${(lost * 100).toFixed(1)}% instead of ${expected * 100}%`);
    }
  }
  return reasons;
}

export function validity(input: ValidityInput): Validity {
  const { events, steps, senders, throttledShare } = input;
  const load: string[] = [];
  const start = Math.min(...steps.map((s) => s.start));
  const end = Math.max(...steps.map((s) => s.end));
  const inRun = (t: number): boolean => t >= start && t <= end;

  for (const sender of senders) {
    const painted = events
      .flatMap((e) => (e.k === 'painted' && e.who === sender.who && e.source === sender.source ? [e.t] : []))
      .filter(inRun)
      .sort((a, b) => a - b);
    const share = painted.length / ((sender.fps * (end - start)) / 1000);
    if (share < MIN_PAINTED) {
      load.push(`${sender.who} ${sender.source}: painted ${(share * 100).toFixed(0)}% of its pictures`);
    }
    const hole = longest(gapsWithin(painted.map((t) => ({ from: t, to: t })), start, end, (ms) => ms > MAX_UNPAINTED_MS));
    if (hole > 0) load.push(`${sender.who} ${sender.source}: painted nothing for ${Math.round(hole)} ms`);
  }
  const encoders = new Map<string, { rows: number; limited: number }>();
  for (const e of events) {
    if (e.k === 'stats' && e.dir === 'out' && e.qualityLimitationReason !== undefined && inRun(e.t)) {
      const key = `${e.who} ${e.source}`;
      const entry = encoders.get(key) ?? { rows: 0, limited: 0 };
      entry.rows++;
      if (e.qualityLimitationReason === 'cpu') entry.limited++;
      encoders.set(key, entry);
    }
    // A stall is logged when it ends, which may be just after the last step.
    if (e.k === 'stall' && e.ms > MAX_STALL_MS && e.t >= start && e.t - e.ms <= end) {
      load.push(`${e.who}: stalled ${e.ms} ms`);
    }
  }
  for (const who of new Set(events.flatMap((e) => (e.k === 'clock' ? [e.who] : [])))) {
    // The audio thread stalls on its own, and then neither plays nor hears.
    for (const { t, ms } of audioClock(events, who).jumps) {
      if (Math.abs(ms) > MAX_STALL_MS && inRun(t)) load.push(`${who}: the audio clock stepped ${Math.round(ms)} ms`);
    }
  }
  for (const [key, { rows, limited }] of encoders) {
    if (limited / rows > MAX_CPU_LIMITED) {
      load.push(`${key}: encoder limited by the processor ${((limited * 100) / rows).toFixed(0)}% of the time`);
    }
  }
  for (const [container, share] of Object.entries(throttledShare)) {
    if (share > MAX_THROTTLED) load.push(`${container}: throttled in ${(share * 100).toFixed(0)}% of periods`);
  }
  const as = (kind: ReasonKind) => (text: string): Reason => ({ kind, text });
  const reasons = [...load.map(as('load')), ...steps.flatMap(shapingFaults).map(as('rig'))];
  return { valid: reasons.length === 0, reasons };
}
