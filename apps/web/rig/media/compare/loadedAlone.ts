/**
 * A server that takes too much CPU slows the browsers of its own side, and those runs are thrown
 * away. If that happens to the candidate much more often than to the reference, its bad runs may be
 * the ones that are missing.
 */
import type { Row } from './rows.ts';
import type { SideName } from './schedule.ts';
import type { PairRecord } from './session.ts';

/** Of the seven tries that the main pairs of a session have at most. */
const TOO_MANY_MORE = 3;

export interface LoadedAlone {
  reference: number;
  candidate: number;
}

/** Tries of the main pairs in which the browsers of one side alone had too little CPU. */
export function loadedAlone(pairs: readonly PairRecord[]): LoadedAlone {
  const count = { reference: 0, candidate: 0 };
  for (const { slot, voidBecause } of pairs) {
    if (slot.kind !== 'main') continue;
    const loaded = (name: SideName) => voidBecause.some(({ side, kind }) => side === name && kind === 'load');
    if (loaded('a') !== loaded('b')) count[loaded('a') ? 'reference' : 'candidate']++;
  }
  return count;
}

export const inDoubt = ({ reference, candidate }: LoadedAlone): boolean => candidate - reference >= TOO_MANY_MORE;

/** In such a session nothing passes. What is worse in the runs that are left is still worse. */
export function withoutPasses(rows: readonly Row[]): Row[] {
  return rows.map((row) =>
    row.verdict?.outcome === 'not-worse' ? { ...row, verdict: { ...row.verdict, outcome: 'can-not-tell' } } : row,
  );
}

export const whyInDoubt = ({ reference, candidate }: LoadedAlone): string =>
  ` The session can not be told: in ${candidate} tries only the browsers of the candidate had too little CPU,` +
  ` in ${reference} only those of the reference.`;
