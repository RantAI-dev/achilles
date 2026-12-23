// Two editors with crossing changes: every lost character is reported, and no character still to be
// seen. How a run works and is judged is in `lostRuns.ts`.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { detachDom } from '../../../../../test/dom';
import { openDom } from './helpers';
import { run, totals } from './lostRuns';

beforeAll(openDom);
afterAll(detachDom);

describe('text lost to overlapping changes', () => {
  afterAll(() => console.log(JSON.stringify(totals)));
  const seeds = Array.from({ length: 60 }, (_, index) => 61 + index);
  test.each(seeds)('is all reported and only it (seed %d)', async (seed) => {
    expect(await run(seed)).toEqual({ visible: [], unasked: [], unreported: [], apart: [] });
  });
});
