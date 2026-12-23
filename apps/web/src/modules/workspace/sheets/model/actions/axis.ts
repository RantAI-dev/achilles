// Where the ids of inserted rows or columns go (writing rule W5).
import * as Y from 'yjs';
import type { AxisTree } from '../axisTree';
import { BATCH_IDS, INSERT_IN_PLACE, LIST_ITEMS, MAX_BATCH_ITEMS, MAX_BATCH_LEVELS, TRANSACTION_ITEMS } from '../limits';
import { itemsHeld, type Step } from '../plan';
import type { Refusal } from '../types';

/** A gap between two items of a batch: where ids read in that place can be written. */
interface Gap {
  batch: Y.Array<unknown>;
  index: number;
}

const ID_BYTES = 20;
const NESTING_ROOM = 100;

function levelOf(batch: Y.Array<unknown>, list: Y.Array<unknown>): number {
  let level = -1;
  for (let at: unknown = batch; at instanceof Y.Array && at !== list; at = at.parent) level += 1;
  return level;
}

function lastGap(batch: Y.Array<unknown>): Gap {
  return { batch, index: batch.length };
}

/**
 * The batches that read at one place, from the deepest before it to the outermost that holds it.
 * The list itself holds only batches, so it is not one of them.
 */
function gapsAt(list: Y.Array<unknown>, start: Gap): Gap[] {
  const out: Gap[] = [start];
  // Batches below the deepest level are not read, so no id goes there.
  for (let gap = start; gap.index > 0 && levelOf(gap.batch, list) < MAX_BATCH_LEVELS; ) {
    const before = gap.batch.get(gap.index - 1);
    if (!(before instanceof Y.Array)) break;
    gap = lastGap(before);
    out.unshift(gap);
  }
  for (let gap = start; gap.batch.parent !== list; ) {
    if (gap.index !== 0 && gap.index !== gap.batch.length) break;
    const parent = gap.batch.parent as Y.Array<unknown>;
    const at = parent.toArray().indexOf(gap.batch);
    gap = { batch: parent, index: gap.index === 0 ? at : at + 1 };
    out.push(gap);
  }
  return out;
}

/** The gap before the id `before`, or the end of the axis. */
function gapBefore(axis: AxisTree, list: Y.Array<unknown>, before: string | null): Gap | null {
  if (before !== null) {
    const place = axis.place(before);
    return place && { batch: place.batch, index: place.index };
  }
  return list.length > 0 ? lastGap(list.get(list.length - 1) as Y.Array<unknown>) : null;
}

const chunks = <T>(items: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

/**
 * New batches at a gap, each made outside undo (W2) and filled by one insert. A batch holds no more
 * than a transaction and its undo may write. Others may fill the batch they nest in meanwhile.
 */
function newBatches(list: Y.Array<unknown>, gap: Gap | 'end', ids: readonly string[], over: Refusal): Step[] {
  const target = gap === 'end' ? list : gap.batch;
  let last: Y.Array<unknown> | null = null;
  return chunks(ids, TRANSACTION_ITEMS).map((part) => {
    const batch = new Y.Array<unknown>();
    const before = last;
    last = batch;
    return {
      kind: 'work',
      tracked: true,
      items: part.length,
      bytes: part.length * ID_BYTES,
      room: () => (target !== list && target.length + 1 > MAX_BATCH_ITEMS ? over : null),
      structure() {
        // After the batch made before this one, wherever other writers moved it.
        const index = before ? target.toArray().indexOf(before) + 1 : gap === 'end' ? list.length : gap.index;
        target.insert(index, [batch]);
      },
      run: () => batch.insert(0, part),
    };
  });
}

/**
 * The steps that put `ids` before the id `before`, or at the end of the axis; null when no batch
 * that reads at that place has room for them. `over` is the refusal when others fill it meanwhile.
 */
export function insertIds(
  axis: AxisTree,
  list: Y.Array<unknown>,
  before: string | null,
  ids: readonly string[],
  over: Refusal,
): Step[] | null {
  const gap = gapBefore(axis, list, before);
  if (!gap) return newBatches(list, 'end', ids, over);
  const gaps = gapsAt(list, gap);
  if (ids.length <= INSERT_IN_PLACE) {
    // Room is left for the batches that later inserts may have to nest in the middle of this one.
    const room = gaps.find(({ batch }) => itemsHeld(batch) + ids.length <= BATCH_IDS - NESTING_ROOM);
    if (room) return [inPlace(room, ids)];
  }
  const outermost = gaps[gaps.length - 1];
  // Beside the batches of the list itself, a new batch grows no batch at all.
  if (outermost.batch.parent === list && (outermost.index === 0 || outermost.index === outermost.batch.length)) {
    const at = list.toArray().indexOf(outermost.batch);
    return newBatches(list, { batch: list, index: outermost.index === 0 ? at : at + 1 }, ids, over);
  }
  const added = Math.ceil(ids.length / TRANSACTION_ITEMS);
  const nestable = gaps.filter(({ batch }) => levelOf(batch, list) < MAX_BATCH_LEVELS);
  // The outermost batch with room for the new ones; a long batch takes them only when no other can.
  const outer =
    [...nestable].reverse().find(({ batch }) => itemsHeld(batch) + added <= BATCH_IDS) ??
    [...nestable].reverse().find(({ batch }) => batch.length + added <= MAX_BATCH_ITEMS);
  if (outer) return newBatches(list, outer, ids, over);
  // No batch can be made here: one that stands takes the ids, if it can hold them.
  const room = gaps.find(({ batch }) => itemsHeld(batch) + ids.length <= LIST_ITEMS);
  if (!room) return null;
  // So few ids are written without a pause, in which others could fill the batch.
  return chunks(ids, TRANSACTION_ITEMS).map((part, i) => inPlace({ batch: room.batch, index: room.index + i * TRANSACTION_ITEMS }, part));
}

function inPlace({ batch, index }: Gap, ids: readonly string[]): Step {
  return {
    kind: 'work',
    tracked: true,
    items: ids.length,
    bytes: ids.length * ID_BYTES,
    run: () => batch.insert(Math.min(index, batch.length), [...ids]),
  };
}
