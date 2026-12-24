/**
 * Rule 17: the frames of a track are stored in the order they were sent. Pictures in another order
 * decode without an error, on a wrong earlier picture.
 */
import type { Opened } from './across';
import type { Link } from './chains';
import type { Frame } from './mlog';
import type { Finding } from './refusal';

/**
 * Whether `next` may follow `last`. The number has 32 bits and wraps. The media server fills a gap in
 * sound with packets of one number; two pictures with one number could be swapped unseen.
 */
function goesOn(last: Frame, next: Frame): boolean {
  const step = (next.rtp - last.rtp) | 0;
  return step > 0 || (step === 0 && next.kind === 'audio');
}

/** Each object on its own, because a chain leaves out what an object repeats, and then each chain. */
export function checkOrder(logs: Opened[], chains: Link[][]): Finding[] {
  const found: Finding[] = [];
  const follow = (last: Frame | undefined, next: Frame, object: string): void => {
    if (last && !goesOn(last, next)) found.push({ object, offset: next.offset, rule: 17, why: `the rtp of track ${next.track} does not go on` });
  };
  for (const { object, log } of logs) {
    const last = new Map<string, Frame>();
    for (const frame of log.frames) {
      const key = `${frame.track}/${frame.kind}`;
      follow(last.get(key), frame, object);
      last.set(key, frame);
    }
  }
  for (const chain of chains) {
    chain.forEach(([item], i) => follow(chain[i - 1]?.[0]!.frame, item!.frame, item!.object.name));
  }
  return found;
}
