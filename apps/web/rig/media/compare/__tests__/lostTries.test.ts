import { describe, expect, test } from 'bun:test';
import type { ReasonKind } from '../../metrics/validity';
import { inDoubt, lostTries } from '../lostTries';
import type { SideName, Slot } from '../schedule';
import type { PairRecord } from '../session';

const load = { load: 1, freeMemoryMb: 1 };
const side = { server: 's', cores: '0-3' };
const made = (kind: Slot['kind'], ...because: [SideName | 'both', ReasonKind, SideName?][]): PairRecord => ({
  slot: { kind, no: 1, cores: { a: '0-3', b: '4-7' }, first: 'a' },
  attempt: 1,
  sides: { a: side, b: side },
  before: load,
  after: load,
  voidBecause: because.map(([name, why, longer]) => ({ side: name, kind: why, reason: 'x', longer })),
});

describe('tries that one side alone lost', () => {
  test('to too little CPU are counted per side, over all tries of the main pairs', () => {
    const pairs = [
      made('main', ['b', 'load'], ['b', 'load']),
      made('main', ['b', 'load'], ['a', 'rig']),
      made('main', ['a', 'load']),
      // Both sides, no side, another reason, and the reference against itself say nothing.
      made('main', ['a', 'load'], ['b', 'load']),
      made('main'),
      made('main', ['b', 'rig']),
      made('noise', ['b', 'load']),
    ];
    expect(lostTries(pairs)).toEqual({ cpu: { reference: 1, candidate: 2 }, pauses: { reference: 0, candidate: 0 } });
  });

  test('to longer pauses are counted too, unless one side alone had too little CPU', () => {
    const pairs = [
      made('main', ['both', 'rig', 'b']),
      made('main', ['both', 'rig', 'a']),
      made('main', ['a', 'load'], ['b', 'load'], ['both', 'rig', 'b']),
      // Counts once, and for the side that was short of CPU.
      made('main', ['a', 'load'], ['both', 'rig', 'b']),
      made('main', ['b', 'load'], ['both', 'rig', 'b']),
      made('main', ['both', 'rig']),
      made('noise', ['both', 'rig', 'b']),
    ];
    expect(lostTries(pairs)).toEqual({ cpu: { reference: 1, candidate: 1 }, pauses: { reference: 1, candidate: 2 } });
  });

  test('put the session in doubt when the candidate has three more', () => {
    const doubt = (cpu: [number, number], pauses: [number, number]) =>
      inDoubt({ cpu: { reference: cpu[0], candidate: cpu[1] }, pauses: { reference: pauses[0], candidate: pauses[1] } });
    expect(doubt([1, 4], [0, 0])).toBe(true);
    expect(doubt([1, 3], [0, 0])).toBe(false);
    expect(doubt([4, 0], [0, 0])).toBe(false);
    expect(doubt([0, 0], [1, 4])).toBe(true);
    expect(doubt([0, 2], [0, 1])).toBe(true);
    // More of the one cause on the reference's side does not hide the other.
    expect(doubt([0, 3], [1, 0])).toBe(true);
    expect(doubt([2, 0], [0, 3])).toBe(true);
  });
});
