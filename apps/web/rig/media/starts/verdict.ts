/** Judges repeated starts of a reference and a candidate using fixed limits. */
import { median } from '../metrics/median.ts';
import type { BrowserKind, StepName } from '../types.ts';
import { WINDOWS, type Heard, type HeardWindow } from './joinNumbers.ts';
import type { JudgedStart } from './judged.ts';
import {
  CANDIDATE_BLOCKS_INSIDE,
  JOIN_LIMITS,
  MIN_ACTIVE_BLOCKS,
  MIN_COUNTED_STARTS,
  MORE_VOID_FOR_LOAD,
  SHARE_LIMITS,
} from './limits.ts';
import type { What } from './records.ts';
import { SHARER, THIRD } from './stage.ts';
import { tooManyVoidForLoad, type Session } from './table.ts';

export type Role = 'reference' | 'candidate';
export type Outcome = 'not-worse' | 'worse' | 'can-not-tell';
export type Unit = 'ms' | 'percent' | 'per10';

export interface Slot {
  role: Role;
  no: number;
}

export interface BlockRecord {
  role: Role;
  no: number;
  attempt: number;
  serverStarted: boolean;
  session: Session;
}

export interface VersusMeta {
  what: What;
  shape: StepName;
  browser: BrowserKind;
  blocks: number;
  startsPerBlock: number;
  servers: Record<Role, string>;
  state: 'running' | 'finished' | 'interrupted' | 'failed';
  stopReason: string | null;
}

export interface RoleStats {
  driven: number;
  counted: number;
  voided: number;
  voidForLoad: number;
  activeBlocks: number;
  tooManyForLoad: boolean;
}

export interface RowVerdict {
  name: string;
  unit: Unit;
  /** undefined means not judged (shown only). */
  limit?: number;
  /** null means "never"; undefined means not measured. */
  reference: number | null | undefined;
  candidate: number | null | undefined;
  /** Candidate minus reference; Infinity/(-Infinity) when one side is never; null when both never; undefined when missing. */
  diff: number | null | undefined;
  /** Largest spread between two reference block medians; Infinity when some block is never and another finite; null when < 2 blocks. */
  noise: number | null;
  outcome: Outcome | 'shown';
  /** Raw never-sharp counts for `per10` display. */
  counts?: { reference: [number, number]; candidate: [number, number] };
}

export interface VersusResult {
  stats: Record<Role, RoleStats>;
  /** True when the candidate lost 3+ more starts to load than the reference (strips `not worse`, keeps `worse`). */
  loadSurplus: boolean;
  /** True when fewer than 12 counted starts, fewer than 3 active blocks, or > 2 of 7 void for load on either side. */
  sessionInDoubt: string[];
  rows: RowVerdict[];
}

/** Reference, candidate, candidate, reference, and so on. */
export function blockSchedule(blocks: number): Slot[] {
  const slots: Slot[] = [];
  for (let i = 0; i < blocks; i++) {
    const first: Role = i % 2 === 0 ? 'reference' : 'candidate';
    const second: Role = first === 'reference' ? 'candidate' : 'reference';
    slots.push({ role: first, no: i + 1 }, { role: second, no: i + 1 });
  }
  return slots;
}

const countedOf = (starts: readonly JudgedStart[]) => starts.filter((s) => s.void.length === 0);

function roleStats(blocks: readonly BlockRecord[]): RoleStats {
  const starts = blocks.flatMap((b) => b.session.starts);
  const counted = countedOf(starts).length;
  const activeBlocks = blocks.filter((b) => countedOf(b.session.starts).length > 0).length;
  const voidForLoad = starts.filter((s) => s.voidForLoad).length;
  return { driven: starts.length, counted, voided: starts.length - counted, voidForLoad, activeBlocks, tooManyForLoad: tooManyVoidForLoad(starts) };
}

// IEEE 754 yields 4/10*10 - 3/10*10 slightly above 1.
const tolOf = (unit: Unit) => (unit === 'per10' ? 1e-9 : 0);

function diffOf(cand: number | null | undefined, ref: number | null | undefined): number | null | undefined {
  if (cand === undefined || ref === undefined) return undefined;
  if (cand === null && ref === null) return null;
  if (cand === null) return Infinity;
  if (ref === null) return -Infinity;
  return cand - ref;
}

function insideLimit(cand: number | null, ref: number | null, limit: number, unit: Unit): boolean {
  if (ref === null) return cand !== null;
  if (cand === null) return false;
  return cand - ref <= limit + tolOf(unit);
}

function noiseOf(blockValues: readonly (number | null | undefined)[]): number | null {
  const usable = blockValues.filter((v): v is number | null => v !== undefined && !Number.isNaN(v));
  if (usable.length < 2) return null;
  const nums = usable.filter((v): v is number => v !== null);
  if (nums.length === 0) return 0;
  if (nums.length < usable.length) return Infinity;
  return Math.max(...nums) - Math.min(...nums);
}

interface MetricSpec {
  name: string;
  unit: Unit;
  limit?: number;
  valueOf: (starts: readonly JudgedStart[]) => number | null | undefined;
  countsOf?: (starts: readonly JudgedStart[]) => [number, number];
}

const medianOf = (pick: (s: JudgedStart) => number | null | undefined) => (starts: readonly JudgedStart[]) =>
  starts.length === 0 ? undefined : median(starts.map(pick));

/** Without any sound its share and its gap are as bad as can be. With sound, a missing value is one the instrument did not get. */
const ofSound = ({ soundMs, windows }: Heard, w: number, value: keyof HeardWindow) =>
  soundMs === null ? null : (windows[w]![value] ?? undefined);

const JOIN_FILLED_LIMITS = [JOIN_LIMITS.filled0To5, JOIN_LIMITS.filled5To10, JOIN_LIMITS.filled10To20] as const;
const JOIN_GAP_LIMITS = [JOIN_LIMITS.gap0To5Ms, JOIN_LIMITS.gap5To10Ms, JOIN_LIMITS.gap10To20Ms] as const;

function specsFor(what: What): MetricSpec[] {
  if (what === 'share') {
    const neverCount = (starts: readonly JudgedStart[]) => starts.filter((s) => s.share!.sharpMs === null).length;
    return [
      { name: 'first picture, ms', unit: 'ms', limit: SHARE_LIMITS.firstPictureMs, valueOf: medianOf((s) => s.share!.firstPictureMs) },
      { name: 'first sharp picture, ms', unit: 'ms', limit: SHARE_LIMITS.sharpMs, valueOf: medianOf((s) => s.share!.sharpMs) },
      { name: 'frozen in the 20 s, ms', unit: 'ms', limit: SHARE_LIMITS.frozenMs, valueOf: medianOf((s) => s.share!.frozenMs) },
      {
        name: 'never sharp, per 10',
        unit: 'per10',
        limit: SHARE_LIMITS.neverSharpPer10,
        valueOf: (starts) => (starts.length === 0 ? undefined : (neverCount(starts) / starts.length) * 10),
        countsOf: (starts) => [neverCount(starts), starts.length],
      },
      { name: 'not sharp, ms', unit: 'ms', valueOf: medianOf((s) => s.share!.notSharpMs) },
    ];
  }
  return [
    { name: 'connected, ms', unit: 'ms', limit: JOIN_LIMITS.connectedMs, valueOf: medianOf((s) => s.join!.connectedMs) },
    ...[SHARER, THIRD].flatMap((from, i): MetricSpec[] => [
      { name: `${from}: first sound, ms`, unit: 'ms', limit: JOIN_LIMITS.soundMs, valueOf: medianOf((s) => s.join!.heard[i]!.soundMs) },
      { name: `${from}: first picture, ms`, unit: 'ms', limit: JOIN_LIMITS.pictureMs, valueOf: medianOf((s) => s.join!.heard[i]!.pictureMs) },
      ...WINDOWS.map(([a, b], w): MetricSpec => ({
        name: `${from}: filled-in sound ${a / 1000} to ${b / 1000} s, %`,
        unit: 'percent',
        limit: JOIN_FILLED_LIMITS[w],
        valueOf: medianOf((s) => ofSound(s.join!.heard[i]!, w, 'filledPercent')),
      })),
      ...WINDOWS.map(([a, b], w): MetricSpec => ({
        name: `${from}: longest gap ${a / 1000} to ${b / 1000} s, ms`,
        unit: 'ms',
        limit: JOIN_GAP_LIMITS[w],
        valueOf: medianOf((s) => ofSound(s.join!.heard[i]!, w, 'longestGapMs')),
      })),
    ]),
  ];
}

function judgeRow(
  spec: MetricSpec,
  refBlocks: readonly BlockRecord[],
  candBlocks: readonly BlockRecord[],
  inDoubt: boolean,
  loadSurplus: boolean,
): RowVerdict {
  const refAll = refBlocks.flatMap((b) => countedOf(b.session.starts));
  const candAll = candBlocks.flatMap((b) => countedOf(b.session.starts));
  const reference = spec.valueOf(refAll);
  const candidate = spec.valueOf(candAll);
  const refPerBlock = refBlocks.map((b) => countedOf(b.session.starts)).filter((s) => s.length > 0).map(spec.valueOf);
  const candPerBlock = candBlocks.map((b) => countedOf(b.session.starts)).filter((s) => s.length > 0).map(spec.valueOf);
  const diff = diffOf(candidate, reference);
  const noise = noiseOf(refPerBlock);
  const counts = spec.countsOf ? { reference: spec.countsOf(refAll), candidate: spec.countsOf(candAll) } : undefined;
  const base: RowVerdict = { name: spec.name, unit: spec.unit, limit: spec.limit, reference, candidate, diff, noise, outcome: 'shown', counts };
  if (spec.limit === undefined) return base;
  if (inDoubt || reference === undefined || candidate === undefined || (reference === null && candidate === null)) {
    return { ...base, outcome: 'can-not-tell' };
  }
  const tol = tolOf(spec.unit);
  if (insideLimit(candidate, reference, spec.limit, spec.unit)) {
    const usableCand = candPerBlock.filter((v): v is number | null => v !== undefined);
    const noiseOk = noise !== null && noise <= spec.limit + tol;
    const insideCount = usableCand.filter((v) => insideLimit(v, reference, spec.limit!, spec.unit)).length;
    const blocksOk = usableCand.length > 0 && insideCount >= Math.ceil(usableCand.length * CANDIDATE_BLOCKS_INSIDE);
    if (!loadSurplus && (noiseOk || blocksOk)) return { ...base, outcome: 'not-worse' };
    return { ...base, outcome: 'can-not-tell' };
  }
  const worse = diff !== null && diff !== undefined && noise !== null && diff > noise + tol;
  return { ...base, outcome: worse ? 'worse' : 'can-not-tell' };
}

function doubtReasons(stats: Record<Role, RoleStats>): string[] {
  const reasons: string[] = [];
  for (const role of ['reference', 'candidate'] as const) {
    const s = stats[role];
    if (s.counted < MIN_COUNTED_STARTS) reasons.push(`${role} has ${s.counted} counted starts (needs ${MIN_COUNTED_STARTS})`);
    if (s.activeBlocks < MIN_ACTIVE_BLOCKS) reasons.push(`${role} has ${s.activeBlocks} blocks with a counted start (needs ${MIN_ACTIVE_BLOCKS})`);
    if (s.tooManyForLoad) reasons.push(`${role} has ${s.voidForLoad} of ${s.driven} starts void for load`);
  }
  return reasons;
}

export function judgeStarts(meta: VersusMeta, blocks: readonly BlockRecord[]): VersusResult {
  const byRole = (role: Role) => blocks.filter((b) => b.role === role);
  const [refBlocks, candBlocks] = [byRole('reference'), byRole('candidate')];
  const stats = { reference: roleStats(refBlocks), candidate: roleStats(candBlocks) };
  const sessionInDoubt = doubtReasons(stats);
  const loadSurplus = stats.candidate.voidForLoad - stats.reference.voidForLoad >= MORE_VOID_FOR_LOAD;
  const rows = specsFor(meta.what).map((spec) => judgeRow(spec, refBlocks, candBlocks, sessionInDoubt.length > 0, loadSurplus));
  return { stats, loadSurplus, sessionInDoubt, rows };
}

/** 130 when interrupted, 1 when stopped by server start failure or nothing counted, else 0. */
export function versusExitCode(meta: VersusMeta, result: VersusResult, stopped: boolean): number {
  if (stopped || meta.state === 'interrupted') return 130;
  if (meta.stopReason !== null || meta.state === 'failed') return 1;
  return result.stats.reference.counted === 0 && result.stats.candidate.counted === 0 ? 1 : 0;
}
