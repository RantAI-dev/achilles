// A table pulled to another size: each live row or column keeps its share of it.
import type * as Y from 'yjs';
import { readTracks, sharedMap } from './raw';
import { MAX_LENGTH } from './styleValues';
import { setting, type Write } from './writer';

const sum = (sizes: readonly number[]) => sizes.reduce((total, size) => total + size, 0);

/**
 * The rows or columns of a table made `total` long together, the last one taking what does not
 * divide. The total given back is larger where each needs at least 1, but never past the largest
 * length: the frame is then not their sum. Without any it stays as asked.
 */
export function scaleTracks(value: unknown, total: number): { total: number; writes: Write[] } {
  const map = sharedMap(value);
  const tracks = map ? readTracks(map).filter((track) => !track.deleted) : [];
  if (!map || tracks.length === 0) return { total, writes: [] };
  // Of the lines and not of the frame: another program may have written one that does not fit.
  const before = sum(tracks.map((track) => track.size));
  const within = (size: number) => Math.min(MAX_LENGTH, Math.max(1, size));
  const sizes = tracks.slice(0, -1).map((track) => within(Math.floor((track.size * total) / before)));
  sizes.push(within(total - sum(sizes)));
  const writes = tracks.flatMap(({ id, size }, at) =>
    sizes[at] === size ? [] : [setting(() => (map.get(id) as Y.Map<unknown>).set('size', sizes[at]), sizes[at])],
  );
  return { total: Math.min(MAX_LENGTH, sum(sizes)), writes };
}
