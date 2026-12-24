/**
 * In which order the frames of one track are decoded. An object without a row may hold the picture
 * a later one builds on, and it may only repeat what a counted object holds. Which of the two is so
 * can not be told, so the frames are decoded both ways.
 */
import { inOrder, type Opened } from './across';
import type { ObjectResult } from './findings';
import type { Frame } from './mlog';

/** One stored frame and what became of it in the chains it is in. */
export interface Item {
  object: ObjectResult;
  frame: Frame;
  /** A mark in this frame may be there. */
  may: boolean;
  decoded: boolean;
  failed: boolean;
  /** A picture that was decoded behind a loss, so on an earlier picture that may be the wrong one. */
  behindLoss: boolean;
  marked: boolean;
}

export type MayShow = (log: Opened, frame: Frame) => boolean;

/** A frame to decode: the item it is taken from first, then those that store the same frame again. */
export type Link = Item[];

interface Stored {
  counted: boolean;
  item: Item;
}

/** Not its time: after a withdrawal the writer moves times to the edge before it stores a frame again. */
const same = (a: Frame, b: Frame): boolean => a.rtp === b.rtp && Buffer.compare(a.data, b.data) === 0;

/**
 * All frames in order, without those a further upload repeats. A repeat comes before anything new of
 * its object; behind a new frame the same bytes build on another picture and are decoded again.
 */
function withoutRepeats(stored: Stored[]): Link[] {
  const links: Link[] = [];
  const earlier = new Map<number, Link[]>();
  let object: ObjectResult | null = null;
  let fresh = false;
  for (const { item } of stored) {
    if (item.object !== object) fresh = false;
    object = item.object;
    const at = earlier.get(item.frame.rtp) ?? [];
    const first = fresh ? undefined : at.find((link) => same(link[0]!.frame, item.frame));
    if (first) {
      first.push(item);
      continue;
    }
    fresh = true;
    const link = [item];
    links.push(link);
    at.push(link);
    earlier.set(item.frame.rtp, at);
  }
  return links;
}

/**
 * At most two chains per track of one worker, whatever the number of objects without a row: one of
 * the counted objects alone, as a composer reads them, and one of all objects in the order of their
 * names. So no frame is decoded more than twice. A chain for every choice of objects without a row
 * would double with each of them, and none of them is an order the writer can have meant: the names
 * follow the order in which it made the objects.
 */
export function chains(logs: Opened[], results: Map<string, ObjectResult>, mayShow: MayShow): Link[][] {
  const tracks = new Map<string, Stored[]>();
  for (const log of [...logs].sort(inOrder)) {
    const object = results.get(log.object)!;
    for (const frame of log.log.frames) {
      // The kind too: a number wrongly used for both is no reason to feed sound to a picture decoder.
      const key = `${log.name.recording}/${log.name.fence}/${frame.track}/${frame.kind}`;
      const item: Item = { object, frame, may: mayShow(log, frame), decoded: false, failed: false, behindLoss: false, marked: false };
      const stored = tracks.get(key) ?? [];
      stored.push({ counted: log.counted, item });
      tracks.set(key, stored);
    }
  }
  return [...tracks.values()].flatMap((stored) => {
    const counted = stored.filter((s) => s.counted);
    return [counted.map((s) => [s.item]), counted.length < stored.length ? withoutRepeats(stored) : []].filter((chain) => chain.length > 0);
  });
}
