// The reports depend on what changed, not on how the changes arrived. Two runs of one seed differ only
// in how waiting updates are handed over.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { detachDom } from '../../../../../test/dom';
import { openDom } from './helpers';
import { run, type Manner } from './lostRuns';
import { deliver, deliverAll, deliverReversed, deliverTogether, type Person } from './pair';

beforeAll(openDom);
afterAll(detachDom);

async function reports(seed: number, manner: Manner): Promise<string[][][]> {
  const lost: string[][][] = [];
  await run(seed, { ...manner, lost });
  return lost;
}

const inOrder = (from: Person, to: Person) => {
  while (from.out.length > 0) deliver(from, to);
};
// Letters that repeat, so that text counted twice can stand for text that is gone.
const letters: Manner['write'] = (random) => ['a', 'b', 'ab', 'aa'][random(4)];

const seeds = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, index) => first + index);

describe('reports of lost text', () => {
  test.each(seeds(31, 60))('are the same when an update holds a change again (seed %d)', async (seed) => {
    const once = await reports(seed, { hand: deliverAll, write: letters });
    expect(await reports(seed, { hand: deliverTogether, write: letters })).toEqual(once);
  });

  test.each(seeds(71, 110))('are the same when the newest update arrives first (seed %d)', async (seed) => {
    const once = await reports(seed, { hand: inOrder });
    expect(await reports(seed, { hand: deliverReversed })).toEqual(once);
  });
});
