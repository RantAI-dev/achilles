// New positions in a list of things (rule W5).
import type { Ordered } from './copy';
import { placeBetween } from './positions';
import { setting, type Write } from './writer';

/** `count` positions before the thing at `at`, and the writes of those that must move to make room. */
export function roomAt(things: readonly Ordered[], at: number, count: number, random: () => bigint): { made: string[]; shifts: Write[] } | null {
  const placed = placeBetween(things.map((thing) => thing.pos), at, count, random);
  return placed && {
    made: placed.made,
    shifts: placed.moved.map(({ index, pos }) => setting(() => things[index].map.set('pos', pos), pos)),
  };
}
