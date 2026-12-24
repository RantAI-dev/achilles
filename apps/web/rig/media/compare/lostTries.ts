/**
 * A server can slow the browsers of its own side by taking too much CPU, or make their sound devices
 * pause, and those tries are thrown away. If that happens to the candidate much more often than to the
 * reference, its bad runs may be the ones that are missing.
 */
import type { Row } from './rows.ts';
import type { SideName } from './schedule.ts';
import type { PairRecord } from './session.ts';

/** Of the seven tries that the main pairs of a session have at most. */
const TOO_MANY_MORE = 3;

export interface LostTries {
  reference: number;
  candidate: number;
}

/**
 * Tries of the main pairs in which the browsers of one side alone had too little CPU, or else, in a
 * pair with uneven pauses, those of one side paused for longer. A try counts once.
 */
export function lostTries(pairs: readonly PairRecord[]): LostTries {
  const count = { reference: 0, candidate: 0 };
  for (const { slot, voidBecause } of pairs) {
    if (slot.kind !== 'main') continue;
    const loaded = (name: SideName) => voidBecause.some(({ side, kind }) => side === name && kind === 'load');
    const alone: SideName = loaded('a') ? 'a' : 'b';
    const side = loaded('a') !== loaded('b') ? alone : voidBecause.find(({ longer }) => longer)?.longer;
    if (side) count[side === 'a' ? 'reference' : 'candidate']++;
  }
  return count;
}

export const inDoubt = ({ reference, candidate }: LostTries): boolean => candidate - reference >= TOO_MANY_MORE;

/** In such a session nothing passes. What is worse in the runs that are left is still worse. */
export function withoutPasses(rows: readonly Row[]): Row[] {
  return rows.map((row) =>
    row.verdict?.outcome === 'not-worse' ? { ...row, verdict: { ...row.verdict, outcome: 'can-not-tell' } } : row,
  );
}

export const whyInDoubt = ({ reference, candidate }: LostTries): string =>
  ` The session can not be told: in ${candidate} tries only the browsers of the candidate had too little CPU` +
  ` or paused their sound for longer, in ${reference} only those of the reference.`;
