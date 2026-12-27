/** The order of the pairs of a session, and which side of a pair gets which cores. */

/** A main pair is reference against candidate, a noise pair reference against reference. */
export type PairKind = 'main' | 'noise';
/** Side `a` is the reference; `b` is the candidate, or the second reference of a noise pair. */
export type SideName = 'a' | 'b';

export interface Slot {
  kind: PairKind;
  /** Counts from 1 within its kind. */
  no: number;
  cores: Record<SideName, string>;
  /** The side whose stack is started first. */
  first: SideName;
}

const CORES = ['0-3', '4-7'] as const;
export const CORES_PER_SIDE = 4;

/** Noise pairs are spread evenly between the main pairs; cores and start order swap with every pair. */
export function schedule(pairs: number, noisePairs: number): Slot[] {
  const kinds: PairKind[] = Array<PairKind>(pairs).fill('main');
  // From the last one backwards, so that an insert does not move the place of the next.
  for (let k = noisePairs; k >= 1; k--) kinds.splice(Math.round((k * pairs) / (noisePairs + 1)), 0, 'noise');
  const count = { main: 0, noise: 0 };
  return kinds.map((kind, index) => {
    const swapped = index % 2 === 1;
    return {
      kind,
      no: ++count[kind],
      cores: { a: CORES[swapped ? 1 : 0], b: CORES[swapped ? 0 : 1] },
      first: swapped ? 'b' : 'a',
    };
  });
}
