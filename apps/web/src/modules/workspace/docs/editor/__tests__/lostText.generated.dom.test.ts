// Two editors with crossing changes: every lost character is reported, and no character still to be
// seen. How a run works and is judged is in `lostRuns.ts`.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { detachDom } from '../../../../../test/dom';
import { openDom } from './helpers';
import { run, totals } from './lostRuns';
import { deliver, deliverAll, deliverTogether } from './pair';

beforeAll(openDom);
afterAll(detachDom);

describe('text lost to overlapping changes', () => {
  afterAll(() => console.log(JSON.stringify(totals)));
  const seeds = Array.from({ length: 60 }, (_, index) => 1 + index);
  // Seeds that once failed. 5019: a deletion arrived before the move whose old place it took.
  // 5049: the editor wrote back while an update was applied, and what it deleted was forgotten.
  const found = [5019, 5049];
  test.each([...seeds, ...found])('is all reported and only it (seed %d)', async (seed) => {
    expect(await run(seed)).toEqual({ visible: [], unasked: [], unreported: [], apart: [] });
  });

  // Here all that waits may come at once, and nothing early. 103039: a report named letters of the
  // first text, which were gone.
  const ways = [deliver, deliver, deliverTogether, deliverAll];
  test.each([103039])('is all reported and only it, handed over whole (seed %d)', async (seed) => {
    expect(await run(seed, { ways })).toEqual({ visible: [], unasked: [], unreported: [], apart: [] });
  });
});
