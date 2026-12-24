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

interface Count {
  reference: number;
  candidate: number;
}

export interface LostTries {
  cpu: Count;
  pauses: Count;
}

/**
 * Tries of the main pairs in which the browsers of one side alone had too little CPU, or else, in a
 * pair with uneven pauses, those of one side paused for longer. A try counts once.
 */
export function lostTries(pairs: readonly PairRecord[]): LostTries {
  const lost: LostTries = { cpu: { reference: 0, candidate: 0 }, pauses: { reference: 0, candidate: 0 } };
  for (const { slot, voidBecause } of pairs) {
    if (slot.kind !== 'main') continue;
    const loaded = (name: SideName) => voidBecause.some(({ side, kind }) => side === name && kind === 'load');
    const longer = voidBecause.find((why) => why.longer)?.longer;
    if (loaded('a') !== loaded('b')) lost.cpu[loaded('a') ? 'reference' : 'candidate']++;
    else if (longer) lost.pauses[longer === 'a' ? 'reference' : 'candidate']++;
  }
  return lost;
}

/** What the reference lost more of one cause does not make up for what the candidate lost more of the other. */
export function inDoubt({ cpu, pauses }: LostTries): boolean {
  const more = ({ reference, candidate }: Count) => Math.max(0, candidate - reference);
  return more(cpu) + more(pauses) >= TOO_MANY_MORE;
}

/** In such a session nothing passes. What is worse in the runs that are left is still worse. */
export function withoutPasses(rows: readonly Row[]): Row[] {
  return rows.map((row) =>
    row.verdict?.outcome === 'not-worse' ? { ...row, verdict: { ...row.verdict, outcome: 'can-not-tell' } } : row,
  );
}

export const whyInDoubt = ({ cpu, pauses }: LostTries): string =>
  ` The session can not be told: in ${cpu.candidate} tries only the browsers of the candidate had too little CPU,` +
  ` in ${cpu.reference} only those of the reference. In ${pauses.candidate} more the sound of the candidate's side` +
  ` paused for longer, in ${pauses.reference} that of the reference's side.`;
