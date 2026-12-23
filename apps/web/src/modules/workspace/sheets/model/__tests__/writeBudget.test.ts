import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { done, type Measure, measure, open, seededDoc } from './helpers';

/** The numbers of W4, with the byte limit halved. */
function withinW4(found: Measure): void {
  expect(found.items).toBeLessThanOrEqual(500);
  expect(found.bytes).toBeLessThanOrEqual(256 * 1024);
  expect(found.list).toBeLessThanOrEqual(2000);
}

/** A block of values, `cols` wide. */
const block = (count: number, cols: number, value: (i: number) => number | string | null) =>
  Array.from({ length: count }, (_, i) => [Math.floor(i / cols) + 1, (i % cols) + 1, value(i)] as [number, number, number | string | null]);

describe('every update stays within rule W4', () => {
  test('a paste of 100,000 cells, writing over it, and clearing it', async () => {
    const { doc, model } = open({}, seededDoc());
    const found = measure(doc);
    // The seed has 1,000 rows of 26 columns.
    await done(model.actions.setCells('s1', block(26_000, 26, (i) => i)));
    for (let row = 0; row < 3; row += 1) await done(model.actions.setCells('s1', block(26_000, 26, (i) => `over ${row} ${i}`)));
    await done(model.actions.setCells('s1', block(26_000, 26, () => null)));
    expect(model.raw.sheets.get('s1')?.cells.size).toBe(0);
    expect(found.updates).toBeGreaterThan(100);
    withinW4(found);
  }, 60_000);

  test('a cut and paste of 40,000 cells that formulas refer to', async () => {
    const { doc, model } = open({}, seededDoc());
    const view = model.view('s1');
    await done(model.actions.setCells('s1', block(20_000, 20, (i) => i)));
    await done(model.actions.setCells('s1', block(20_000, 20, (i) => `=\`r${Math.floor(i / 20) + 1},c${(i % 20) + 1}\``).map(([row, col, value]) => [row, col + 6, value] as const)));
    const found = measure(doc);
    await done(model.actions.moveCells('s1', { top: 1, left: 1, bottom: 1000, right: 6 }, 's1', 1, 21));
    expect([view.cellAt(1, 1), view.cellAt(1, 21), view.cellAt(1, 7)]).toEqual([undefined, 0, '=`r1,c21`']);
    withinW4(found);
  }, 60_000);

  test('long texts are split by their bytes', async () => {
    const { doc, model } = open({}, seededDoc());
    const found = measure(doc);
    await done(model.actions.setCells('s1', block(60, 1, () => 'é'.repeat(30_000))));
    await done(model.actions.setCells('s1', block(60, 1, () => null)));
    withinW4(found);
  });

  test('a cell written over and over does not grow one list without end', () => {
    const { doc, model } = open({}, seededDoc());
    const found = measure(doc);
    for (let i = 0; i < 5_000; i += 1) model.actions.setCells('s1', [[1, 1, i]]);
    expect(model.view('s1').cellAt(1, 1)).toBe(4_999);
    withinW4(found);
  }, 60_000);
});

/** Many entries of one key in one batch, as writers who were offline leave them. */
function repeated(values: readonly (number | string)[]): Y.Doc {
  const doc = seededDoc();
  const batch = new Y.Array<[string, number | string]>();
  (doc.getMap<Y.Map<unknown>>('sheets').get('s1')?.get('cells') as Y.Array<unknown>).push([batch]);
  batch.push(values.map((value): [string, number | string] => ['r1:c1', value]));
  return doc;
}

/** What another client reads in the first cell after each update. */
function seenByOthers(doc: Y.Doc): unknown[] {
  const replica = new Y.Doc();
  Y.applyUpdate(replica, Y.encodeStateAsUpdate(doc));
  const { model } = open({}, replica);
  const seen: unknown[] = [];
  doc.on('update', (update: Uint8Array) => {
    Y.applyUpdate(replica, update, 'remote');
    seen.push(model.view('s1').cellAt(1, 1));
  });
  return seen;
}

describe('a key with more entries than a transaction may delete', () => {
  const many = Array.from({ length: 900 }, (_, i) => i);

  test('is written over several updates, and reads right after each', async () => {
    for (const written of ['new', null]) {
      const doc = repeated(many);
      const { model } = open({}, doc);
      const found = measure(doc);
      const seen = seenByOthers(doc);
      const view = model.view('s1');
      await done(model.actions.setCells('s1', [[1, 1, written], [1, 2, 'beside'], [2, 1, 'below']]));
      expect(view.cellAt(1, 1)).toBe(written ?? undefined);
      expect(seen.filter((value) => value !== 899 && value !== (written ?? undefined))).toEqual([]);
      await done(model.undo());
      expect([view.cellAt(1, 1), view.cellAt(1, 2), view.cellAt(2, 1)]).toEqual([899, undefined, undefined]);
      expect(seen.filter((value) => value !== 899 && value !== (written ?? undefined))).toEqual([]);
      withinW4(found);
    }
  });

  test('is split by the bytes of all its entries', async () => {
    const doc = repeated(Array.from({ length: 6 }, (_, i) => `${i}${'é'.repeat(30_000)}`));
    const { model } = open({}, doc);
    const found = measure(doc);
    await done(model.actions.setCells('s1', [[1, 1, 'new']]));
    await done(model.undo());
    withinW4(found);
  });

  test('reads each of them a few times at most', async () => {
    const texts = Array.from({ length: 390 }, (_, i) => `mark${i} ${'x'.repeat(2_000)}`);
    const doc = repeated(texts);
    const { model } = open({}, doc);
    const { encode } = TextEncoder.prototype;
    let reads = 0;
    TextEncoder.prototype.encode = function (input) {
      if (input?.startsWith('"mark')) reads += 1;
      return encode.call(this, input);
    };
    try {
      await done(model.actions.setCells('s1', [[1, 1, 'new']]));
    } finally {
      TextEncoder.prototype.encode = encode;
    }
    expect(model.view('s1').cellAt(1, 1)).toBe('new');
    expect(reads).toBeLessThanOrEqual(2 * texts.length);
  });

  test('counts every entry it takes away towards the limit of cells', async () => {
    const doc = repeated([1, 2, 3]);
    const batch = new Y.Array<[string, number]>();
    (doc.getMap<Y.Map<unknown>>('sheets').get('s1')?.get('cells') as Y.Array<unknown>).push([batch]);
    batch.push(Array.from({ length: 249_999 }, (_, i): [string, number] => [`x${i}:c1`, 1]));
    const { model } = open({}, doc);
    // Two entries fewer for the first cell, one more for the second.
    expect(model.actions.setCells('s1', [[1, 1, 2], [1, 2, 1]])).toEqual({ done: true });
  }, 60_000);
});
