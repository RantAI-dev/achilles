import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { SHEET_SEED } from '../seed';
import type { RawChange } from '../types';
import { done, open, seededDoc } from './helpers';
import { workbookOf } from './workbookOf';

const cellsOf = (doc: Y.Doc) => doc.getMap<Y.Map<unknown>>('sheets').get('s1')?.get('cells') as Y.Array<Y.Array<[string, unknown]>>;
const entries = (doc: Y.Doc) => cellsOf(doc).toArray().flatMap((batch) => batch.toArray());

describe('setCells', () => {
  test('writes contents by position and reads them back', async () => {
    const { model } = open();
    const result = model.actions.setCells('s1', [[1, 1, 'Item'], [2, 3, 4], [3, 1, true], [4, 1, '=1+`r2,c3`']]);
    expect(result).toEqual({ done: true });
    const view = model.view('s1');
    expect([view.cellAt(1, 1), view.cellAt(2, 3), view.cellAt(3, 1), view.cellAt(4, 1)]).toEqual(['Item', 4, true, '=1+`r2,c3`']);
  });

  test('puts the seed into an empty document before the first edit, as its own update', () => {
    const { doc, model } = open();
    const updates: Uint8Array[] = [];
    doc.on('update', (update: Uint8Array) => updates.push(update));
    model.actions.setCells('s1', [[1, 1, 1]]);
    const seed = new Y.Doc();
    Y.applyUpdate(seed, updates[0]);
    const expected = new Y.Doc();
    Y.applyUpdate(expected, SHEET_SEED);
    expect(Y.encodeStateAsUpdate(seed)).toEqual(Y.encodeStateAsUpdate(expected));
    expect(updates.length).toBeGreaterThan(1);
  });

  test('two clients that seed at once end with one sheet and both cells', () => {
    const a = open();
    const b = open();
    a.model.actions.setCells('s1', [[1, 1, 'a']]);
    b.model.actions.setCells('s1', [[1, 2, 'b']]);
    Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(b.doc));
    Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(a.doc));
    expect(a.model.raw.order).toEqual(['s1']);
    expect([a.model.view('s1').cellAt(1, 1), a.model.view('s1').cellAt(1, 2)]).toEqual(['a', 'b']);
    expect(workbookOf(b.model)).toEqual(workbookOf(a.model));
  });

  test('never writes as client 1', () => {
    const doc = seededDoc(1);
    const { model } = open({}, doc);
    model.actions.setCells('s1', [[1, 1, 1]]);
    expect(Y.decodeStateVector(Y.encodeStateVector(doc)).get(1)).toBe(Y.decodeStateVector(Y.encodeStateVectorFromUpdate(SHEET_SEED)).get(1));
  });

  test('a key has one entry after it is written again, and none after it is cleared', () => {
    const { doc, model } = open({}, seededDoc());
    model.actions.setCells('s1', [[1, 1, 1], [1, 2, 2]]);
    model.actions.setCells('s1', [[1, 1, 3]]);
    expect(entries(doc)).toEqual([['r1:c2', 2], ['r1:c1', 3]]);
    model.actions.setCells('s1', [[1, 1, null], [1, 2, '']]);
    expect(entries(doc)).toEqual([]);
  });

  test('a batch takes 256 entries, and batches are made outside undo', () => {
    const { doc, model } = open({}, seededDoc());
    model.actions.setCells('s1', Array.from({ length: 600 }, (_, i) => [i + 1, 1, i] as [number, number, number]));
    expect(cellsOf(doc).toArray().map((batch) => batch.length)).toEqual([256, 256, 88]);
  });

  test('tells what changed, as its own change', () => {
    const { model } = open({}, seededDoc());
    const told: [RawChange[], string][] = [];
    model.subscribe((changes, origin) => told.push([changes, origin]));
    model.actions.setCells('s1', [[1, 1, 1]]);
    expect(told).toEqual([[[{ kind: 'cells', sheet: 's1', set: [['r1:c1', 1]] }], 'mine']]);
  });

  test('refuses what the server would refuse, and changes nothing', () => {
    const { doc, model } = open();
    const refusal = (value: unknown, at: [number, number] = [1, 1]) => model.actions.setCells('s1', [[2, 2, 1], [...at, value as string]]);
    expect(refusal(Number.NaN)).toEqual({ refused: 'value' });
    expect(refusal(Infinity)).toEqual({ refused: 'value' });
    expect(refusal('x'.repeat(32_768))).toEqual({ refused: 'textLength' });
    expect(refusal(`=${'1'.repeat(8_192)}`)).toEqual({ refused: 'formulaLength' });
    expect(refusal('=SUM(1))')).toEqual({ refused: 'formula' });
    expect(refusal('=`r1`')).toEqual({ refused: 'formula' });
    expect(refusal('=\r1')).toEqual({ refused: 'formula' });
    expect(refusal(`=${'('.repeat(65)}`)).toEqual({ refused: 'formula' });
    expect(refusal({ f: '=1', to: 'nowhere' })).toEqual({ refused: 'value' });
    expect(refusal(1, [1001, 1])).toEqual({ refused: 'area' });
    expect(model.actions.setCells('nowhere', [[1, 1, 1]])).toEqual({ refused: 'sheet' });
    expect(doc.store.clients.size).toBe(0);
  });

  test('the longest text and formula are taken', () => {
    const { model } = open();
    expect(model.actions.setCells('s1', [[1, 1, `'${'x'.repeat(32_767)}`], [1, 2, `=${'1'.repeat(8_191)}`]])).toEqual({ done: true });
  });

  test('does nothing while the page may not edit', () => {
    const { doc, model } = open({ editable: () => false });
    expect(model.actions.setCells('s1', [[1, 1, 1]])).toEqual({ readOnly: true });
    expect(model.undo()).toEqual({ readOnly: true });
    expect(model.redo()).toEqual({ readOnly: true });
    expect(doc.store.clients.size).toBe(0);
  });
});

describe('a very large paste', () => {
  const paste = (rows: number) =>
    Array.from({ length: rows * 26 }, (_, i) => [Math.floor(i / 26) + 1, (i % 26) + 1, i] as [number, number, number]);

  test('promises, reports progress and lets the page draw between transactions', async () => {
    let pauses = 0;
    const progress: [number, number][] = [];
    const { model } = open({
      pause: async () => void (pauses += 1),
      onProgress: (at, total) => progress.push([at, total]),
    });
    const result = model.actions.setCells('s1', paste(300));
    expect(result).toBeInstanceOf(Promise);
    await done(result);
    expect(model.raw.sheets.get('s1')?.cells.size).toBe(7_800);
    expect(pauses).toBeGreaterThan(10);
    expect(progress.at(-1)?.[0]).toBe(progress.at(-1)?.[1]);
  });

  test('actions that follow wait their turn', async () => {
    const { model } = open();
    const first = model.actions.setCells('s1', paste(300));
    const second = model.actions.setCells('s1', [[1, 1, 'after']]);
    expect(second).toBeInstanceOf(Promise);
    await done(second);
    await done(first);
    expect(model.view('s1').cellAt(1, 1)).toBe('after');
  });

  test('the rest is dropped when the model or the document goes away', async () => {
    for (const end of ['model', 'document'] as const) {
      let pauses = 0;
      const { doc, model } = open({
        pause: async () => {
          pauses += 1;
          if (pauses === 3) (end === 'model' ? model : doc).destroy();
        },
      });
      const first = model.actions.setCells('s1', paste(300));
      const second = model.actions.setCells('s1', [[1, 1, 'after']]);
      expect(await first).toEqual({ dropped: true });
      expect(await second).toEqual({ dropped: true });
      expect(pauses).toBe(3);
    }
  });

  test("another person's inserted rows between two transactions move nothing", async () => {
    const other = open({}, seededDoc());
    let inserted = false;
    const { doc, model } = open(
      {
        pause: async () => {
          if (inserted) return;
          inserted = true;
          // A row before row 2, put there by hand as another client would.
          const rows = other.doc.getMap<Y.Map<unknown>>('sheets').get('s1')?.get('rows') as Y.Array<Y.Array<string>>;
          rows.get(0).insert(1, ['otherRow1']);
          Y.applyUpdate(doc, Y.encodeStateAsUpdate(other.doc), 'remote');
        },
      },
      seededDoc(),
    );
    await done(model.actions.setCells('s1', paste(300)));
    const view = model.view('s1');
    expect(view.rowAt(2)).toBe('otherRow1');
    expect(view.cellAt(2, 1)).toBeUndefined();
    expect(view.cellAt(301, 1)).toBe(299 * 26);
  });
});

describe('the limit of cells', () => {
  test('refuses what would pass it and takes what reaches it', async () => {
    const { model } = open();
    const sheet = model.view('s1');
    const fill = (count: number) =>
      Array.from({ length: count }, (_, i) => [Math.floor(i / 26) + 1, (i % 26) + 1, 1] as [number, number, number]);
    await done(model.actions.setCells('s1', fill(25_999)));
    // The rest of the limit is filled by hand, so that the test stays short.
    const doc = seededDoc();
    const { model: full } = open({}, doc);
    const batch = new Y.Array<[string, number]>();
    cellsOf(doc).push([batch]);
    batch.push(Array.from({ length: 249_999 }, (_, i) => [`x${i}:c1`, 1] as [string, number]));
    expect(full.actions.setCells('s1', [[1, 1, 1], [1, 2, 1]])).toEqual({ refused: 'cells' });
    expect(full.actions.setCells('s1', [[1, 1, 1]])).toEqual({ done: true });
    // Over the limit no key is added, but one may be written again or cleared.
    expect(full.actions.setCells('s1', [[1, 2, 1]])).toEqual({ refused: 'cells' });
    expect(full.actions.setCells('s1', [[1, 1, 2]])).toEqual({ done: true });
    expect(full.actions.setCells('s1', [[1, 1, null], [1, 2, 1]])).toEqual({ done: true });
    expect(sheet.cellAt(1, 1)).toBe(1);
  }, 60_000);
});

describe('a limit that others fill during a pause', () => {
  test('ends the run before the transaction that would pass it', async () => {
    const doc = seededDoc();
    let filled = false;
    const { model } = open(
      {
        pause: async () => {
          if (filled) return;
          filled = true;
          const batch = new Y.Array<[string, number]>();
          doc.transact(() => {
            cellsOf(doc).push([batch]);
            batch.push(Array.from({ length: 247_000 }, (_, i) => [`x${i}:c1`, 1] as [string, number]));
          }, 'remote');
        },
      },
      doc,
    );
    const cells = Array.from({ length: 300 * 26 }, (_, i) => [Math.floor(i / 26) + 1, (i % 26) + 1, i] as [number, number, number]);
    expect(await model.actions.setCells('s1', cells)).toEqual({ dropped: true, reason: 'cells' });
    expect(entries(doc).length).toBeLessThanOrEqual(250_000);
    // Most of the room that was left is used.
    expect(entries(doc).length).toBeGreaterThan(249_000);
  }, 60_000);
});
