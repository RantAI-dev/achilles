/** Judges repeated starts of a reference and a candidate using fixed limits. */
import { median } from '../metrics/median.ts';
import type { BrowserKind, StepName } from '../types.ts';
import { WINDOWS, type Heard, type HeardWindow } from './joinNumbers.ts';
import type { JudgedStart } from './judged.ts';
import {
  COUNT_WORSE_EXCESS,
  JOIN_LIMITS,
  LOAD_SHARE_GAP,
  MIN_ACTIVE_BLOCKS,
  MIN_COUNTED_STARTS,
  MIN_USABLE_PAIRS,
  NEIGHBOUR_PAIRS_SHARE,
  SHARE_LIMITS,
  SINGLE_STARTS_BESIDE,
  SINGLE_STARTS_INSIDE,
  SLOWER_THAN_ALL_STARTS,
} from './limits.ts';
import type { What } from './records.ts';
import { SHARER, THIRD } from './stage.ts';
import { tooManyVoidForLoad, type Session } from './table.ts';
import { isBroken } from './validate.ts';

export type Role = 'reference' | 'candidate';
export type Outcome = 'not-worse' | 'worse' | 'can-not-tell';
export type Unit = 'ms' | 'percent' | 'per10';

export interface Slot { role: Role; no: number }
export interface BlockRecord { role: Role; no: number; attempt: number; serverStarted: boolean; session: Session }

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
  loadShare: number;
  activeBlocks: number;
  tooManyForLoad: boolean;
}

export interface RowVerdict {
  name: string;
  unit: Unit;
  limit?: number;
  /** null means "never"; undefined means not measured. */
  reference: number | null | undefined;
  candidate: number | null | undefined;
  /** Candidate minus reference; Infinity/(-Infinity) when one side is never; null when both never. */
  diff: number | null | undefined;
  /** Spread across reference block values; Infinity when mixed finite and never; null when < 2 blocks. */
  noise: number | null;
  outcome: Outcome | 'shown';
  broken: boolean;
  /** Raw failure counts `[failed, usable]` for `per10` rows. */
  counts?: { reference: [number, number]; candidate: [number, number] };
}

export interface VersusResult {
  stats: Record<Role, RoleStats>;
  /** Candidate minus reference load-void share. */
  loadShareDiff: number;
  candLostMoreLoad: boolean;
  refLostMoreLoad: boolean;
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

/** One block per slot: the last attempt whose server started. */
export function selectedBlocks(blocks: readonly BlockRecord[]): BlockRecord[] {
  const picked = new Map<string, BlockRecord>();
  for (const block of blocks) {
    if (!block.serverStarted) continue;
    const key = `${block.role}:${block.no}`;
    const prev = picked.get(key);
    if (!prev || block.attempt > prev.attempt) picked.set(key, block);
  }
  return [...picked.values()];
}

const countedOf = (starts: readonly JudgedStart[]) => starts.filter((s) => s.void.length === 0);

function roleStats(blocks: readonly BlockRecord[]): RoleStats {
  const starts = blocks.flatMap((b) => b.session.starts);
  const counted = countedOf(starts).length;
  const activeBlocks = blocks.filter((b) => countedOf(b.session.starts).length > 0).length;
  const voidForLoad = starts.filter((s) => s.voidForLoad).length;
  const loadShare = starts.length === 0 ? 0 : voidForLoad / starts.length;
  return { driven: starts.length, counted, voided: starts.length - counted, voidForLoad, loadShare, activeBlocks, tooManyForLoad: tooManyVoidForLoad(starts) };
}

// IEEE 754 yields 4/12 vs 13/30 slightly above 1 per 10.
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
  const usable = blockValues.filter((v): v is number | null => v !== undefined);
  if (usable.length < 2) return null;
  const nums = usable.filter((v): v is number => v !== null);
  if (nums.length === 0) return 0;
  if (nums.length < usable.length) return Infinity;
  return Math.max(...nums) - Math.min(...nums);
}

/** Without any sound its share and its gap are as bad as can be. With sound, a missing value is one the instrument did not get. */
const ofSound = ({ soundMs, windows }: Heard, w: number, value: keyof HeardWindow) =>
  isBroken(soundMs) ? 'broken' : soundMs === null ? null : (windows[w]![value] ?? undefined);

const cleanValue = (raw: unknown): { value: number | null | undefined; broken: boolean } =>
  isBroken(raw) ? { value: undefined, broken: true } : { value: raw as number | null | undefined, broken: false };

interface ValueSpec {
  kind: 'value';
  name: string;
  unit: 'ms' | 'percent';
  limit?: number;
  pick: (s: JudgedStart) => unknown;
}
interface CountSpec {
  kind: 'count';
  name: string;
  unit: 'per10';
  limit: number;
  /** Returns true when failed, false when succeeded, `'broken'` when any checked field is broken. */
  failed: (s: JudgedStart) => boolean | 'broken';
}
type MetricSpec = ValueSpec | CountSpec;

const JOIN_FILLED_LIMITS = [JOIN_LIMITS.filled0To5, JOIN_LIMITS.filled5To10, JOIN_LIMITS.filled10To20] as const;
const JOIN_GAP_LIMITS = [JOIN_LIMITS.gap0To5Ms, JOIN_LIMITS.gap5To10Ms, JOIN_LIMITS.gap10To20Ms] as const;

const checkNull = (raw: unknown): boolean | 'broken' => (raw === undefined || isBroken(raw) ? 'broken' : raw === null);
const connOrField = (s: JudgedStart, field: unknown): boolean | 'broken' => {
  const c = checkNull(s.join!.connectedMs);
  return c === true ? true : c === 'broken' ? 'broken' : checkNull(field);
};

function specsFor(what: What): MetricSpec[] {
  if (what === 'share') {
    return [
      { kind: 'value', name: 'first picture, ms', unit: 'ms', limit: SHARE_LIMITS.firstPictureMs, pick: (s) => s.share!.firstPictureMs },
      { kind: 'value', name: 'first sharp picture, ms', unit: 'ms', limit: SHARE_LIMITS.sharpMs, pick: (s) => s.share!.sharpMs },
      { kind: 'value', name: 'frozen in the 20 s, ms', unit: 'ms', limit: SHARE_LIMITS.frozenMs, pick: (s) => s.share!.frozenMs },
      { kind: 'count', name: 'never sharp, per 10', unit: 'per10', limit: SHARE_LIMITS.neverSharpPer10, failed: (s) => checkNull(s.share!.sharpMs) },
      { kind: 'value', name: 'not sharp, ms', unit: 'ms', pick: (s) => s.share!.notSharpMs },
    ];
  }
  return [
    { kind: 'value', name: 'connected, ms', unit: 'ms', limit: JOIN_LIMITS.connectedMs, pick: (s) => s.join!.connectedMs },
    { kind: 'count', name: 'never connected, per 10', unit: 'per10', limit: JOIN_LIMITS.neverConnectedPer10, failed: (s) => checkNull(s.join!.connectedMs) },
    ...[SHARER, THIRD].flatMap((from, i): MetricSpec[] => [
      { kind: 'value', name: `${from}: first sound, ms`, unit: 'ms', limit: JOIN_LIMITS.soundMs, pick: (s) => s.join!.heard[i]!.soundMs },
      { kind: 'count', name: `${from}: never heard, per 10`, unit: 'per10', limit: JOIN_LIMITS.neverHeardPer10, failed: (s) => connOrField(s, s.join!.heard[i]!.soundMs) },
      { kind: 'value', name: `${from}: first picture, ms`, unit: 'ms', limit: JOIN_LIMITS.pictureMs, pick: (s) => s.join!.heard[i]!.pictureMs },
      { kind: 'count', name: `${from}: never seen, per 10`, unit: 'per10', limit: JOIN_LIMITS.neverSeenPer10, failed: (s) => connOrField(s, s.join!.heard[i]!.pictureMs) },
      // Counts concealed samples, so less is better.
      ...WINDOWS.map(([a, b], w): MetricSpec => ({
        kind: 'value', name: `${from}: filled-in sound ${a / 1000} to ${b / 1000} s, %`, unit: 'percent', limit: JOIN_FILLED_LIMITS[w],
        pick: (s) => ofSound(s.join!.heard[i]!, w, 'filledPercent'),
      })),
      ...WINDOWS.map(([a, b], w): MetricSpec => ({
        kind: 'value', name: `${from}: longest gap ${a / 1000} to ${b / 1000} s, ms`, unit: 'ms', limit: JOIN_GAP_LIMITS[w],
        pick: (s) => ofSound(s.join!.heard[i]!, w, 'longestGapMs'),
      })),
    ]),
  ];
}

function judgeCountRow(spec: CountSpec, refBlocks: readonly BlockRecord[], candBlocks: readonly BlockRecord[], ctx: JudgeCtx): RowVerdict {
  const tally = (blocks: readonly BlockRecord[]) => {
    let broken = false;
    let activeBlocks = 0;
    const perBlock: (number | undefined)[] = [];
    let [k, n] = [0, 0];
    for (const block of blocks) {
      let [bk, bn] = [0, 0];
      for (const s of countedOf(block.session.starts)) {
        const res = spec.failed(s);
        if (res === 'broken') { broken = true; continue; }
        bn++;
        if (res) bk++;
      }
      if (bn > 0) { activeBlocks++; perBlock.push((bk / bn) * 10); }
      k += bk;
      n += bn;
    }
    return { k, n, activeBlocks, broken, perBlock, rate: n === 0 ? undefined : (k / n) * 10 };
  };
  const [ref, cand] = [tally(refBlocks), tally(candBlocks)];
  const broken = ref.broken || cand.broken;
  const diff = diffOf(cand.rate, ref.rate);
  const noise = noiseOf(ref.perBlock);
  const base: RowVerdict = {
    name: spec.name, unit: spec.unit, limit: spec.limit, reference: ref.rate, candidate: cand.rate,
    diff, noise, outcome: 'can-not-tell', broken, counts: { reference: [ref.k, ref.n], candidate: [cand.k, cand.n] },
  };
  const enough = ref.n >= MIN_COUNTED_STARTS && cand.n >= MIN_COUNTED_STARTS && ref.activeBlocks >= MIN_ACTIVE_BLOCKS && cand.activeBlocks >= MIN_ACTIVE_BLOCKS;
  if (ctx.inDoubt || !enough || ref.rate === undefined || cand.rate === undefined) return base;
  if (insideLimit(cand.rate, ref.rate, spec.limit, spec.unit)) {
    return { ...base, outcome: !ctx.candLostMoreLoad && !broken ? 'not-worse' : 'can-not-tell' };
  }
  const excessOk = cand.k * ref.n - ref.k * cand.n >= COUNT_WORSE_EXCESS * ref.n;
  const worse = !ctx.refLostMoreLoad && excessOk && noise !== null && typeof diff === 'number' && diff > noise + tolOf(spec.unit);
  return { ...base, outcome: worse ? 'worse' : 'can-not-tell' };
}

function judgeValueRow(spec: ValueSpec, refBlocks: readonly BlockRecord[], candBlocks: readonly BlockRecord[], ctx: JudgeCtx): RowVerdict {
  const collect = (blocks: readonly BlockRecord[]) => {
    let broken = false;
    const all: (number | null)[] = [];
    const byNo = new Map<number, number | null>();
    const countedNos = new Set<number>();
    for (const block of blocks) {
      const counted = countedOf(block.session.starts);
      if (counted.length > 0) countedNos.add(block.no);
      const vals: (number | null)[] = [];
      for (const s of counted) {
        const cleaned = cleanValue(spec.pick(s));
        if (cleaned.broken) broken = true;
        else if (cleaned.value !== undefined) vals.push(cleaned.value);
      }
      if (vals.length > 0) byNo.set(block.no, median(vals) ?? null);
      all.push(...vals);
    }
    return { all, byNo, countedNos, broken, med: all.length === 0 ? undefined : median(all) };
  };
  const [ref, cand] = [collect(refBlocks), collect(candBlocks)];
  const broken = ref.broken || cand.broken;
  const diff = diffOf(cand.med, ref.med);
  const noise = noiseOf([...ref.byNo.values()]);
  const base: RowVerdict = { name: spec.name, unit: spec.unit, limit: spec.limit, reference: ref.med, candidate: cand.med, diff, noise, outcome: 'shown', broken };
  if (spec.limit === undefined) return base;
  let [usablePairs, totalPairs, pairsInside, pairsOutside] = [0, 0, 0, 0];
  for (const no of ref.countedNos) {
    if (!cand.countedNos.has(no)) continue;
    const [r, c] = [ref.byNo.get(no), cand.byNo.get(no)];
    if (r === null && c === null) continue;
    totalPairs++;
    // A block with counted starts but no value counts against both `not worse` and `worse`, never as a usable pair.
    if (r === undefined || c === undefined) continue;
    usablePairs++;
    if (insideLimit(c, r, spec.limit, spec.unit)) pairsInside++;
    else pairsOutside++;
  }
  const enough =
    ref.all.length >= MIN_COUNTED_STARTS && cand.all.length >= MIN_COUNTED_STARTS &&
    ref.byNo.size >= MIN_ACTIVE_BLOCKS && cand.byNo.size >= MIN_ACTIVE_BLOCKS &&
    usablePairs >= MIN_USABLE_PAIRS;
  if (ctx.inDoubt || !enough || ref.med === undefined || cand.med === undefined || (ref.med === null && cand.med === null)) {
    return { ...base, outcome: 'can-not-tell' };
  }
  const tol = tolOf(spec.unit);
  const needed = Math.ceil(totalPairs * NEIGHBOUR_PAIRS_SHARE);
  if (insideLimit(cand.med, ref.med, spec.limit, spec.unit)) {
    const refMed = ref.med;
    const startInside = (v: number | null) => v !== null && (refMed === null || v - refMed <= spec.limit! + tol);
    const candShare = cand.all.filter(startInside).length / cand.all.length;
    const refShare = ref.all.filter(startInside).length / ref.all.length;
    const startsOk = candShare >= SINGLE_STARTS_INSIDE - 1e-9 || candShare >= refShare - SINGLE_STARTS_BESIDE - 1e-9;
    const refHasNever = ref.all.some((v) => v === null);
    const refSlowest = refHasNever ? null : Math.max(...(ref.all as number[]));
    const slowerThanAll = refSlowest === null ? 0 : cand.all.filter((v) => v === null || v - refSlowest > spec.limit! + tol).length;
    const tailOk = slowerThanAll < SLOWER_THAN_ALL_STARTS;
    return { ...base, outcome: !ctx.candLostMoreLoad && !broken && startsOk && tailOk && pairsInside >= needed ? 'not-worse' : 'can-not-tell' };
  }
  const worse = !ctx.refLostMoreLoad && noise !== null && typeof diff === 'number' && diff > noise + tol && pairsOutside >= needed;
  return { ...base, outcome: worse ? 'worse' : 'can-not-tell' };
}

interface JudgeCtx { inDoubt: boolean; candLostMoreLoad: boolean; refLostMoreLoad: boolean }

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
  const active = selectedBlocks(blocks);
  const byRole = (role: Role) => active.filter((b) => b.role === role);
  const [refBlocks, candBlocks] = [byRole('reference'), byRole('candidate')];
  const stats = { reference: roleStats(refBlocks), candidate: roleStats(candBlocks) };
  const sessionInDoubt = doubtReasons(stats);
  const loadShareDiff = stats.candidate.loadShare - stats.reference.loadShare;
  const ctx: JudgeCtx = {
    inDoubt: sessionInDoubt.length > 0,
    candLostMoreLoad: loadShareDiff >= LOAD_SHARE_GAP - 1e-9,
    refLostMoreLoad: loadShareDiff <= -LOAD_SHARE_GAP + 1e-9,
  };
  const rows = specsFor(meta.what).map((spec) =>
    spec.kind === 'count' ? judgeCountRow(spec, refBlocks, candBlocks, ctx) : judgeValueRow(spec, refBlocks, candBlocks, ctx),
  );
  return { stats, loadShareDiff, candLostMoreLoad: ctx.candLostMoreLoad, refLostMoreLoad: ctx.refLostMoreLoad, sessionInDoubt, rows };
}

export function isPass(meta: VersusMeta, result: VersusResult): boolean {
  const judged = result.rows.filter((r) => r.outcome !== 'shown');
  return meta.state === 'finished' && meta.stopReason === null && judged.length > 0 && judged.every((r) => r.outcome === 'not-worse');
}

/** 0 only when the session finished cleanly with counted starts on both sides; signal code on stop; else 1. */
export function versusExitCode(meta: VersusMeta, result: VersusResult, stopped: boolean, signalCode = 130): number {
  if (stopped) return signalCode;
  if (meta.state !== 'finished' || meta.stopReason !== null) return 1;
  return result.stats.reference.counted > 0 && result.stats.candidate.counted > 0 ? 0 : 1;
}
