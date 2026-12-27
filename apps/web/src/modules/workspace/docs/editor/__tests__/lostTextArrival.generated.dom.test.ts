// The reports depend on what changed, not on how the changes arrived. Two runs of one seed differ only
// in how waiting updates are handed over. Where every character is its own, each run is judged too.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { detachDom } from '../../../../../test/dom';
import { openDom } from './helpers';
import { run, type Manner } from './lostRuns';
import { deliver, deliverAll, deliverReversed, deliverTogether, type Person } from './pair';

beforeAll(openDom);
afterAll(detachDom);

async function ran(seed: number, manner: Manner) {
  const lost: string[][][] = [];
  const faults = await run(seed, { ...manner, lost });
  return { faults, lost };
}

const none = { visible: [], unasked: [], unreported: [], apart: [] };

const inOrder = (from: Person, to: Person) => {
  while (from.out.length > 0) deliver(from, to);
};
// Letters that repeat, so that text counted twice can stand for text that is gone.
const letters: Manner['write'] = (random) => ['a', 'b', 'ab', 'aa'][random(4)];

const seeds = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, index) => first + index);

describe('reports of lost text', () => {
  test.each(seeds(31, 60))('are the same when an update holds a change again (seed %d)', async (seed) => {
    // With repeated letters `run` cannot tell whose a character is, so only the two are compared.
    const once = await ran(seed, { hand: deliverAll, write: letters });
    expect((await ran(seed, { hand: deliverTogether, write: letters })).lost).toEqual(once.lost);
  });

  // Seeds that once failed. 3098: a report named letters of the first text, which were gone.
  test.each([...seeds(71, 110), 3098])('are the same when the newest update arrives first (seed %d)', async (seed) => {
    const once = await ran(seed, { hand: inOrder });
    expect(once.faults).toEqual(none);
    expect(await ran(seed, { hand: deliverReversed })).toEqual(once);
  });
});
