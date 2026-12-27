/** The rows of a comparison and what they say, against limits fixed before the first run. */
import { median } from '../metrics/median.ts';
import { SHARE_LIMITS } from '../starts/limits.ts';
import type { CaseId, CaseValues, Value } from './values.ts';

export type Role = 'reference' | 'candidate';
/** The values of each side, by case. */
export type Pair = Record<Role, Partial<Record<CaseId, CaseValues>>>;

/** How much worse than the reference the candidate may be. */
export const LIMITS: Record<CaseId, Record<string, number>> = {
  a: { gone: 1000, stretched: 1000, filled: 2 },
  b: {
    gone: 1000, filled: 2, firstPicture: SHARE_LIMITS.firstPictureMs, sharp: SHARE_LIMITS.sharpMs, frozen: SHARE_LIMITS.frozenMs,
  },
  c: { firstSound: 500, firstPicture: 1000, fullHeight: 5000, gone: 500 },
  d: { gone: 1000, filled: 2, frozen: 4000, fullHeight: 5000 },
};
/** Between ben and cleo, on each server by itself. */
export const BETWEEN_LIMITS = { frozen: 500, gone: 200 } as const;

/**
 * `both`: the reference breaks a limit of its own too, and the candidate is not worse than it by more than
 * that limit, so the break is not counted against the candidate. "Never" on both sides is one too.
 */
export type Verdict = 'inside' | 'outside' | 'both' | 'not measured';

export interface Row {
  case: CaseId;
  name: string;
  limit: number;
  /** Medians over the pairs. */
  reference: Value | string;
  candidate: Value | string;
  /** Median of candidate minus reference, on the rows where the two are compared. */
  diff?: number;
  verdict: Verdict;
}

/** The order turns in each pair, so that neither side is always the one that runs first. */
export const orderOf = (pair: number): Role[] => (pair % 2 ? ['reference', 'candidate'] : ['candidate', 'reference']);

const missingIn = (values: readonly Value[]) => values.find((v): v is { missing: string } => v !== null && typeof v === 'object');
const over = (values: readonly Value[]): Value => missingIn(values) ?? median(values as (number | null)[]) ?? null;

/** "Never" is infinitely long, so a candidate that never gets there is over every limit. */
function difference(reference: number | null, candidate: number | null): number {
  if (reference === candidate) return 0;
  if (candidate === null) return Infinity;
  return reference === null ? -Infinity : candidate - reference;
}

function middleOf(differences: number[]): number {
  const sorted = differences.sort((a, b) => (a === b ? 0 : a < b ? -1 : 1));
  const half = sorted.length >> 1;
  return sorted.length % 2 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2;
}

/** The median of the differences of the pairs, all of which have a number on both sides. */
const apart = (reference: readonly Value[], candidate: readonly Value[]) =>
  middleOf(reference.map((r, i) => difference(r as number | null, candidate[i] as number | null)));

/** A candidate that is never there in the middle, where the reference is, is worse whatever the pairs say. */
const onlyCandidateNever = (row: Pick<Row, 'reference' | 'candidate'>) => row.candidate === null && row.reference !== null;
/** Two endless differences of opposite sign in the middle of an even count give no number to write. */
const written = (diff: number) => (Number.isNaN(diff) ? {} : { diff });

export function rowsOf(pairs: readonly Pair[], cases: readonly CaseId[]): Row[] {
  return cases.flatMap((id) => {
    const read = (role: Role, pick: (values: CaseValues) => Value | undefined): Value[] =>
      pairs.map((pair) => {
        const values = pair[role][id];
        const value = values ? pick(values) : undefined;
        return value === undefined ? { missing: 'the case gave no value' } : value;
      });
    const beside = Object.entries(LIMITS[id]).map(([name, limit]): Row => {
      const [reference, candidate] = (['reference', 'candidate'] as const).map((role) => read(role, (v) => v.own[name]));
      const row = { case: id, name, limit, reference: over(reference!), candidate: over(candidate!) };
      if (missingIn([...reference!, ...candidate!])) return { ...row, verdict: 'not measured' };
      const diff = apart(reference!, candidate!);
      if (onlyCandidateNever(row)) return { ...row, ...written(diff), verdict: 'outside' };
      if (Number.isNaN(diff)) return { ...row, verdict: 'not measured' };
      // Never on both sides says nothing good about the candidate, and may be the instrument.
      if (row.reference === null && row.candidate === null) return { ...row, diff, verdict: 'both' };
      return { ...row, diff, verdict: diff <= limit ? 'inside' : 'outside' };
    });
    const byItself = (Object.entries(BETWEEN_LIMITS) as ['frozen' | 'gone', number][]).map(([name, limit]): Row => {
      const [reference, candidate] = (['reference', 'candidate'] as const).map((role) => read(role, (v) => v.others[name]));
      const row = { case: id, name: `ben and cleo ${name}`, limit, reference: over(reference!), candidate: over(candidate!) };
      const broken = (v: Value) => v === null || (typeof v === 'number' && v > limit);
      if (missingIn(candidate!)) return { ...row, verdict: 'not measured' };
      if (!broken(row.candidate)) return { ...row, verdict: 'inside' };
      if (!broken(row.reference)) return { ...row, verdict: 'outside' };
      const diff = apart(reference!, candidate!);
      if (onlyCandidateNever(row)) return { ...row, ...written(diff), verdict: 'outside' };
      if (Number.isNaN(diff)) return { ...row, verdict: 'not measured' };
      return { ...row, diff, verdict: diff > limit ? 'outside' : 'both' };
    });
    const lost = (role: Role) => [...new Set(pairs.flatMap((pair) => pair[role][id]?.lost ?? []))];
    const [reference, candidate] = [lost('reference'), lost('candidate')];
    const ran = pairs.every((pair) => pair.candidate[id]);
    // Once is enough: a disconnect in one pair is not averaged away by the others.
    const who = (list: string[]) => list.map((entry) => entry.split(' ')[0]);
    const more = who(candidate).some((name) => !who(reference).includes(name));
    const verdict = more ? 'outside' : candidate.length ? 'both' : ran ? 'inside' : 'not measured';
    // A side that did not run lost nobody, and that must not read like a side that kept everybody.
    const names = (role: Role, list: string[]) =>
      list.join(', ') || (pairs.every((pair) => pair[role][id]) ? 'nobody' : 'not measured (the case did not run)');
    const row = { case: id, name: 'disconnected', limit: 0, reference: names('reference', reference), candidate: names('candidate', candidate) };
    return [...beside, ...byItself, { ...row, verdict }];
  });
}

/** Below three pairs a row is only inside or outside, never a verdict. */
export function words(row: Row, pairs: number): string {
  if (row.verdict === 'not measured' || row.verdict === 'both') return row.verdict;
  if (pairs < 3) return `${row.verdict}, ${pairs === 1 ? 'one pair' : `${pairs} pairs`}`;
  if (!(row.name in LIMITS[row.case])) return row.verdict;
  return row.verdict === 'inside' ? 'not worse' : 'worse';
}

/** 0 only when there are rows, every one is inside and no side failed. */
export function exitCode(rows: readonly Row[], sideFailed = false): 0 | 1 | 2 {
  if (rows.some((row) => row.verdict === 'outside')) return 1;
  return !sideFailed && rows.length > 0 && rows.every((row) => row.verdict === 'inside') ? 0 : 2;
}
