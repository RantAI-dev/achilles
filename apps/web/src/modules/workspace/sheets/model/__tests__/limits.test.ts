import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { ENTRY_LISTS, ID_LISTS } from '../sheetMirror';
import type { ActionReturn, SheetModel } from '../types';
import { batchesOf, done, importedDoc, open, seededDoc } from './helpers';

const sheets = (doc: Y.Doc) => doc.getMap<Y.Map<unknown>>('sheets');
const many = <T>(count: number, make: (i: number) => T): T[] => Array.from({ length: count }, (_, i) => make(i));

/** A batch of items put there by hand, as another client could. */
function fill(doc: Y.Doc, sheet: string, list: string, items: unknown[]): void {
  const batch = new Y.Array<unknown>();
  doc.transact(() => {
    (sheets(doc).get(sheet)?.get(list) as Y.Array<unknown>).push([batch]);
    batch.push(items);
  }, 'remote');
}

/** An empty sheet that is not in the workbook and still counts. */
function hidden(doc: Y.Doc): string {
  const map = new Y.Map<unknown>();
  doc.transact(() => {
    sheets(doc).set('aside', map);
    for (const key of [...ID_LISTS, ...ENTRY_LISTS]) map.set(key, new Y.Array());
    map.set('merges', new Y.Map());
  }, 'remote');
  return 'aside';
}

const block = (rows: number) => many(rows * 26, (i) => [Math.floor(i / 26) + 1, (i % 26) + 1, i] as [number, number, number]);

describe('a key with several entries counts each of them', () => {
  const entries = (values: unknown[]) => [...values.map((value): [string, unknown] => ['r1:c1', value]), ...many(249_999, (i): [string, unknown] => [`x${i}:c1`, 'no'])];

  test('when a style is set', () => {
    const doc = seededDoc();
    fill(doc, 's1', 'cellStyles', entries(['no', 'no', 'no']));
    const { model } = open({}, doc);
    // Two entries fewer for the first cell, one more for the second.
    expect(model.actions.setStyle('s1', { top: 1, left: 1, bottom: 1, right: 2 }, { bold: true })).toEqual({ done: true });
  }, 60_000);

  test('when rows are sized', () => {
    const doc = seededDoc();
    fill(doc, 's1', 'rowProps', [...many(3, () => ['r1', { size: 10 }]), ...many(249_999, (i) => [`x${i}`, { size: 10 }])]);
    const { model } = open({}, doc);
    expect(model.actions.resizeRows('s1', 1, 2, 40)).toEqual({ done: true });
  }, 60_000);
});

interface Case {
  name: string;
  reason: string;
  /** Before the action: what it works on. */
  before?(model: SheetModel, doc: Y.Doc): unknown;
  act(model: SheetModel): ActionReturn;
  /** What another person writes during the first pause. */
  meanwhile(doc: Y.Doc): void;
  held(doc: Y.Doc): number;
  max: number;
}

const listLength = (list: unknown): number =>
  list instanceof Y.Array ? list.toArray().reduce((sum: number, item) => sum + (item instanceof Y.Array ? listLength(item) : 1), 0) : 0;
const total = (doc: Y.Doc, list: string): number => [...sheets(doc).values()].reduce((sum, sheet) => sum + listLength(sheet.get(list)), 0);
const merges = (doc: Y.Doc): number => [...sheets(doc).values()].reduce((sum, sheet) => sum + (sheet.get('merges') as Y.Map<string>).size, 0);

const rowsAdded = async (model: SheetModel) => void (await done(model.actions.insertRows('s1', 1001, 9_000)));
const filled = async (model: SheetModel) => void (await done(model.actions.setCells('s1', block(200))));
const copy = (model: SheetModel) => model.actions.duplicateSheet('s1', 'Copy');

const CASES: Case[] = [
  {
    name: 'cell styles',
    reason: 'cellStyles',
    act: (model) => model.actions.setStyle('s1', { top: 1, left: 1, bottom: 300, right: 25 }, { bold: true }),
    meanwhile: (doc) => fill(doc, hidden(doc), 'cellStyles', many(247_000, (i) => [`x${i}:c1`, 'no'])),
    held: (doc) => total(doc, 'cellStyles'),
    max: 250_000,
  },
  {
    name: 'props',
    reason: 'props',
    before: rowsAdded,
    act: (model) => model.actions.resizeRows('s1', 1, 9_000, 40),
    meanwhile: (doc) => fill(doc, hidden(doc), 'rowProps', many(247_000, (i) => [`x${i}`, { size: 10 }])),
    held: (doc) => total(doc, 'rowProps'),
    max: 250_000,
  },
  {
    name: 'rows of one sheet',
    reason: 'rows',
    act: (model) => model.actions.insertRows('s1', 1001, 9_000),
    meanwhile: (doc) => fill(doc, 's1', 'rows', many(197_000, (i) => `x${i}`)),
    held: (doc) => listLength(sheets(doc).get('s1')?.get('rows')),
    max: 200_000,
  },
  {
    name: 'ids of rows and columns',
    reason: 'axisIds',
    act: (model) => model.actions.insertRows('s1', 1001, 9_000),
    meanwhile: (doc) => fill(doc, hidden(doc), 'rows', many(495_000, (i) => `x${i}`)),
    held: (doc) => total(doc, 'rows') + total(doc, 'cols'),
    max: 500_000,
  },
  {
    name: 'deleted ids',
    reason: 'axisIds',
    before: rowsAdded,
    act: (model) => model.actions.deleteRows('s1', 1, 9_000),
    meanwhile: (doc) => fill(doc, hidden(doc), 'deletedRows', many(498_000, (i) => `x${i}`)),
    held: (doc) => total(doc, 'deletedRows'),
    max: 500_000,
  },
  {
    name: 'styles',
    reason: 'styles',
    async before(model) {
      for (let i = 0; i < 500; i += 1) await done(model.actions.setStyle('s1', { top: i + 1, left: 1, bottom: i + 1, right: 1 }, { size: 1 + (i % 400), font: `f${i}` }));
      await filled(model);
    },
    act: (model) => model.actions.setStyle('s1', { top: 1, left: 1, bottom: 500, right: 25 }, { bold: true }),
    meanwhile: (doc) => doc.transact(() => {
      const styles = doc.getMap('styles');
      for (let i = styles.size; i < 3_990; i += 1) styles.set(`other${i}`, { italic: true });
    }, 'remote'),
    held: (doc) => doc.getMap('styles').size,
    max: 4_000,
  },
  {
    name: 'merges',
    reason: 'merges',
    async before(model) {
      await filled(model);
      await done(model.actions.merge('s1', { top: 1, left: 1, bottom: 1, right: 2 }));
    },
    act: copy,
    meanwhile(doc) {
      const id = hidden(doc);
      doc.transact(() => {
        const map = sheets(doc).get(id)?.get('merges') as Y.Map<string>;
        for (let i = 0; i < 9_999; i += 1) map.set(`x${i}:c1`, `x${i}:c2`);
      }, 'remote');
    },
    held: merges,
    max: 10_000,
  },
  {
    name: 'names',
    reason: 'names',
    async before(model, doc) {
      await filled(model);
      doc.transact(() => doc.getMap('names').set('s1/total', '=`r1,c1`'), 'remote');
    },
    act: copy,
    meanwhile: (doc) => doc.transact(() => {
      const names = doc.getMap('names');
      for (let i = names.size; i < 2_000; i += 1) names.set(`n${i}`, '=1');
    }, 'remote'),
    held: (doc) => doc.getMap('names').size,
    max: 2_000,
  },
  {
    name: 'tabs',
    reason: 'sheets',
    before: filled,
    act: copy,
    meanwhile: (doc) => doc.transact(() => {
      const order = doc.getArray('order');
      order.push(many(200 - order.length, (i) => `x${i}`));
    }, 'remote'),
    held: (doc) => doc.getArray('order').length,
    max: 200,
  },
];

/** A model whose first pause after `arm` lets another person write. */
function paused(doc: Y.Doc, meanwhile: (doc: Y.Doc) => void) {
  let armed = false;
  const { model } = open(
    {
      pause: async () => {
        if (!armed) return;
        armed = false;
        meanwhile(doc);
      },
    },
    doc,
  );
  return { doc, model, arm: () => void (armed = true) };
}

const mergesOf = (doc: Y.Doc, sheet: string) => sheets(doc).get(sheet)?.get('merges') as Y.Map<string>;

describe('a merge that another person takes away first', () => {
  /** 10,000 merges after the pause: the one of `s1` is gone, and others came. */
  function crowded(others: number) {
    const doc = seededDoc();
    const aside = hidden(doc);
    doc.transact(() => many(others, (i) => mergesOf(doc, aside).set(`x${i}:c1`, `x${i}:c2`)), 'remote');
    return paused(doc, () =>
      doc.transact(() => {
        mergesOf(doc, 's1').forEach((_, key) => mergesOf(doc, 's1').delete(key));
        for (let i = others; i < 10_000; i += 1) mergesOf(doc, aside).set(`x${i}:c1`, `x${i}:c2`);
      }, 'remote'),
    );
  }

  test('makes no room for the merge of a move', async () => {
    const { model, arm } = crowded(9_990);
    await filled(model);
    await done(model.actions.merge('s1', { top: 1, left: 1, bottom: 1, right: 2 }));
    const { sheet } = (await done(model.actions.addSheet('Other'))) as { sheet: string };
    arm();
    expect(await model.actions.moveCells('s1', { top: 1, left: 1, bottom: 200, right: 26 }, sheet, 1, 1)).toEqual({ dropped: true, reason: 'merges' });
  }, 60_000);

  test('nor for a merge over many others', async () => {
    const { model, arm, doc } = crowded(5_000);
    doc.transact(() => {
      for (let i = 0; i < 4_500; i += 1) {
        const [row, col] = [1 + (i % 500), 1 + 2 * Math.floor(i / 500)];
        mergesOf(doc, 's1').set(`r${row}:c${col}`, `r${row}:c${col + 1}`);
      }
    }, 'remote');
    arm();
    expect(await model.actions.merge('s1', { top: 1, left: 1, bottom: 500, right: 18 })).toEqual({ dropped: true, reason: 'merges' });
  }, 60_000);

  test('is no matter when its whole sheet went', async () => {
    const doc = seededDoc();
    const { model, arm } = paused(doc, () => doc.transact(() => sheets(doc).delete('s1'), 'remote'));
    await filled(model);
    await done(model.actions.merge('s1', { top: 1, left: 1, bottom: 1, right: 2 }));
    const { sheet } = (await done(model.actions.addSheet('Other'))) as { sheet: string };
    arm();
    await done(model.actions.moveCells('s1', { top: 1, left: 1, bottom: 200, right: 26 }, sheet, 1, 1));
    expect(model.view(sheet).merges).toEqual([{ top: 1, left: 1, bottom: 1, right: 2 }]);
  });
});

describe('a batch that another person fills during a pause', () => {
  const rows = (doc: Y.Doc) => (sheets(doc).get('big')?.get('rows') as Y.Array<Y.Array<unknown>>).get(0);

  test('takes no more batches than it can hold, and none stays empty', async () => {
    const doc = importedDoc(8_000);
    const { model, arm } = paused(doc, () => doc.transact(() => rows(doc).insert(10, many(60, () => new Y.Array())), 'remote'));
    arm();
    expect(await model.actions.insertRows('big', 4_000, 60_000)).toEqual({ dropped: true, reason: 'rows' });
    expect(batchesOf(doc, 'big', 'rows').longest).toBeLessThanOrEqual(8_192);
    const empty = rows(doc).toArray().filter((item) => item instanceof Y.Array && item.length === 0);
    expect(empty.length).toBe(60);
    expect(model.view('big').rowCount).toBeGreaterThan(8_000);
  }, 60_000);
});

describe('a limit that another person fills during a pause', () => {
  for (const { name, reason, before, act, meanwhile, held, max } of CASES) {
    test(name, async () => {
      const doc = seededDoc();
      let armed = false;
      const { model } = open(
        {
          pause: async () => {
            if (!armed) return;
            armed = false;
            meanwhile(doc);
          },
        },
        doc,
      );
      await before?.(model, doc);
      armed = true;
      expect(await act(model)).toEqual({ dropped: true, reason: reason as never });
      expect(armed).toBe(false);
      expect(held(doc)).toBeLessThanOrEqual(max);
    }, 60_000);
  }
});
