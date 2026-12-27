import { describe, expect, test } from 'bun:test';
import type { CalcChange, StoredCell } from '../types';
import { book, sheet } from './support/engine';
import { harness, LOAD_CAP, opened, value, type HarnessOptions } from './support/harness';

describe('after a careful calculation succeeded', () => {
  type World = Awaited<ReturnType<typeof opened>>;
  /** The first worker stops at `=boom`, so the second one has calculated with care. */
  const careful = (cells: [string, StoredCell][] = [], options: HarnessOptions = {}) => opened([['r1:c1', '=boom'], ...cells], options);
  const nextCare = async (world: World, ...cells: [string, StoredCell | null][]) => {
    const before = world.last().received.length;
    const worker = world.last();
    world.set(...cells);
    await world.run();
    const sent = worker.received[before];
    return sent.kind === 'changes' && sent.careful;
  };

  test('later changes are calculated with care on the same worker', async () => {
    const world = await careful();
    expect(await nextCare(world, ['r2:c1', 1])).toBe(true);
    expect(await nextCare(world, ['r3:c1', 'a'], ['r2:c1', null])).toBe(true);
    world.change({ kind: 'cellStyles', sheet: 's1', set: [['r3:c1', 'bold']] });
    await world.run();
    expect(world.last().received.at(-1)).toMatchObject({ careful: true });
    expect(world.workers).toHaveLength(2);
    expect(world.read('r1:c1')).toEqual(value({ error: '#CAREFUL' }, '#CAREFUL'));
  });

  test('a formula that is set gets one normal try, with the usual recovery', async () => {
    const world = await careful();
    expect(await nextCare(world, ['r2:c1', '=sum'])).toBe(false);
    expect(world.workers).toHaveLength(3);
    expect(world.last().received[0]).toMatchObject({ kind: 'load', careful: true });
    expect(world.client.getSnapshot().status).toBe('ready');
    expect(await nextCare(world, ['r3:c1', 1])).toBe(true);
    expect(world.workers).toHaveLength(3);
  });

  test('so does an array formula', async () => {
    const world = await careful();
    expect(await nextCare(world, ['r2:c1', { f: '=sum', to: 'r3:c1' }])).toBe(false);
  });

  test.each<[string, StoredCell | null]>([['cleared', null], ['overwritten with a number', 5]])(
    'a formula that is %s gets one, and without it the care ends',
    async (_how, cell) => {
      const world = await careful();
      expect(await nextCare(world, ['r1:c1', cell])).toBe(false);
      expect(await nextCare(world, ['r2:c1', 1])).toBe(false);
      expect(world.workers).toHaveLength(2);
    },
  );

  test('a formula that was there when the worker was loaded counts, and one set later', async () => {
    const world = await careful([['r2:c1', '=sum']]);
    expect(await nextCare(world, ['r2:c1', 3])).toBe(false);
    expect(world.workers).toHaveLength(3);
    // The cell holds no formula any more.
    expect(await nextCare(world, ['r2:c1', 4])).toBe(true);
    await nextCare(world, ['r3:c1', '=sum']);
    expect(world.workers).toHaveLength(4);
    expect(await nextCare(world, ['r3:c1', null])).toBe(false);
  });

  test('a formula set while the careful worker calculates is tried after it', async () => {
    const world = await opened([['r1:c1', 1]]);
    world.document.apply([{ kind: 'cells', sheet: 's1', set: [['r1:c1', '=boom']] }]);
    world.last().crash();
    world.set(['r2:c1', '=sum']);
    await world.run();
    expect(world.workers[1].received.map((message) => message.kind === 'changes' && message.careful)).toEqual([false, false]);
  });

  test('retry and load calculate in full again', async () => {
    for (const again of ['retry', 'load'] as const) {
      const world = await careful();
      world.document.apply([{ kind: 'cells', sheet: 's1', set: [['r1:c1', 1]] }]);
      world.client[again]();
      expect(world.last().received[0]).toMatchObject({ kind: 'load', careful: false });
      await world.run();
      expect(await nextCare(world, ['r2:c1', 2])).toBe(false);
    }
  });

  test('also when that calculation was the try of a failed client', async () => {
    const world = await careful([], { prepare: (worker, index) => index === 1 && (worker.hangs = true) });
    world.clock.advance(LOAD_CAP);
    await world.run();
    expect(world.client.getSnapshot().status).toBe('failed');
    world.set(['r2:c1', 1]);
    await world.run();
    expect(world.client.getSnapshot().status).toBe('ready');
    expect(await nextCare(world, ['r2:c1', 2])).toBe(true);
  });
});

describe('a row, column or sheet that goes away while careful', () => {
  type Extra = Partial<Parameters<typeof sheet>[1]>;
  const rows: Extra = { rows: ['r1', 'r2', 'r3'], cols: ['c1', 'c2'] };
  const structure = (extra: Extra) => {
    const { cells: _cells, cellStyles: _styles, ...value } = sheet([], { ...rows, ...extra });
    return { kind: 'sheet' as const, sheet: 's1', value };
  };
  /** `=boom` sits in `r1:c1`, `=sum` in `r2:c2`, and `r3` and a second sheet's `r1` hold no formula. */
  async function careful(extra: Extra = {}) {
    const world = harness({
      sheets: [['s1', sheet([['r1:c1', '=boom'], ['r2:c2', '=sum'], ['r3:c2', 1]], { ...rows, ...extra })], ['s2', sheet([['r1:c1', 1]])]],
      book: book(['s1', 's2']),
    });
    world.client.load();
    await world.run();
    expect(world.workers).toHaveLength(2);
    /** Applies the change and says whether it was calculated with care. */
    const care = async (change: CalcChange) => {
      const worker = world.last();
      const before = worker.received.length;
      world.change(change);
      await world.run();
      const sent = worker.received[before];
      return sent.kind === 'changes' && sent.careful;
    };
    return { ...world, care };
  }

  test.each<[string, CalcChange]>([
    ['a row, listed as deleted', structure({ deletedRows: ['r1'] })],
    ['a row, gone from the list', structure({ rows: ['r2', 'r3'] })],
    ['a column, listed as deleted', structure({ deletedCols: ['c1'] })],
    ['a column, gone from the list', structure({ cols: ['c2'] })],
    ['a sheet', { kind: 'book', value: book(['s2']) }],
  ])('%s with the formula that stopped the engine ends the care', async (_what, change) => {
    const world = await careful();
    expect(await world.care(change)).toBe(false);
    expect(world.workers).toHaveLength(2);
    expect(world.client.valueOf('s1', 'r1:c1')).toBeNull();
    expect(await world.care({ kind: 'cells', sheet: 's1', set: [['r3:c2', 2]] })).toBe(false);
  });

  test('a removed formula that did not stop the engine gets one normal try, with the usual recovery', async () => {
    const world = await careful();
    expect(await world.care(structure({ deletedRows: ['r2'] }))).toBe(false);
    expect(world.workers).toHaveLength(3);
    expect(world.client.getSnapshot().status).toBe('ready');
    expect(await world.care({ kind: 'cells', sheet: 's1', set: [['r3:c2', 2]] })).toBe(true);
  });

  test.each<[string, Extra]>([
    ['listed as deleted', { deletedRows: ['r2'] }],
    ['gone from the list', { rows: ['r1', 'r3'] }],
  ])('a formula in a row already %s when the worker was loaded does not count', async (_how, without) => {
    const world = await careful(without);
    // The column holds no other formula.
    expect(await world.care(structure({ ...without, deletedCols: ['c2'] }))).toBe(true);
    expect(world.workers).toHaveLength(2);
  });

  test('nor does clearing a formula in a removed row', async () => {
    const world = await careful({ deletedRows: ['r2'] });
    expect(await world.care({ kind: 'cells', sheet: 's1', set: [['r2:c2', null]] })).toBe(true);
    expect(world.workers).toHaveLength(2);
  });

  test('a formula counts again when its row comes back', async () => {
    const world = await careful({ deletedRows: ['r2'] });
    expect(await world.care(structure({ deletedRows: [] }))).toBe(true);
    expect(await world.care(structure({ deletedRows: ['r2'] }))).toBe(false);
  });

  test('a row no list names holds no formula, neither while the list is empty nor once it names others', async () => {
    const world = await careful();
    world.change({ kind: 'sheet', sheet: 's3', value: structure({ rows: [], cols: [] }).value });
    world.change({ kind: 'book', value: book(['s1', 's2', 's3']) });
    await world.run();
    expect(await world.care({ kind: 'cells', sheet: 's3', set: [['r1:c1', '=sum']] })).toBe(true);
    expect(await world.care({ kind: 'sheet', sheet: 's3', value: structure({ rows: ['r2'], cols: ['c1'] }).value })).toBe(true);
    expect(world.workers).toHaveLength(2);
  });

  test('a list that is left empty takes its formulas away', async () => {
    const world = await careful();
    expect(await world.care(structure({ rows: [] }))).toBe(false);
  });

  test('is counted once', async () => {
    const world = await careful();
    await world.care(structure({ deletedRows: ['r2'] }));
    expect(await world.care(structure({ deletedRows: ['r2'] }))).toBe(true);
    expect(world.workers).toHaveLength(3);
  });

  test.each<[string, CalcChange]>([
    ['a resize', structure({ rowProps: [['r1', { size: 40 }]] })],
    ['a rename', structure({ name: 'Plan' })],
    ['an insert', structure({ rows: ['r0', 'r1', 'r2', 'r3'], cols: ['c1', 'c2', 'c3'] })],
    ['a move', structure({ rows: ['r3', 'r2', 'r1'] })],
    ['a row without a formula going', structure({ deletedRows: ['r3'] })],
    ['a sheet without a formula going', { kind: 'book', value: book(['s1']) }],
    ['a sheet joining', { kind: 'book', value: book(['s1', 's2', 's3']) }],
  ])('%s leaves the care on', async (_what, change) => {
    const world = await careful();
    expect(await world.care(change)).toBe(true);
    expect(world.workers).toHaveLength(2);
  });
});
