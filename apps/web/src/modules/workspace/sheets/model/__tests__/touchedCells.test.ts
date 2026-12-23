import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { a1, touchedCells } from '../touchedCells';
import { open, seededDoc } from './helpers';

/** The updates this document makes while `run` runs. */
function captured(doc: Y.Doc, run: () => void): Uint8Array[] {
  const updates: Uint8Array[] = [];
  const keep = (update: Uint8Array) => updates.push(update);
  doc.on('update', keep);
  run();
  doc.off('update', keep);
  return updates;
}

describe('touchedCells', () => {
  test('names cells in A1 notation', () => {
    expect([a1(1, 1), a1(2, 26), a1(3, 27), a1(10, 52), a1(1, 702), a1(1, 703), a1(200_000, 16_384)]).toEqual([
      'A1',
      'Z2',
      'AA3',
      'AZ10',
      'ZZ1',
      'AAA1',
      'XFD200000',
    ]);
  });

  test('gives the cells the updates wrote, in sheet and row order, as text', () => {
    const { doc, model } = open({}, seededDoc());
    model.actions.setCells('s1', [[9, 9, 'before']]);
    let other = '';
    const updates = captured(doc, () => {
      model.actions.setCells('s1', [
        [3, 1, false],
        [1, 2, 'b'],
        [1, 1, 7],
        [2, 1, '=1+1'],
        [2, 2, "'007"],
        [2, 3, { f: '=2', to: 'r3:c3' }],
      ]);
      other = (model.actions.addSheet('Other') as { sheet: string }).sheet;
      model.actions.setCells(other, [[1, 1, true]]);
    });
    expect(touchedCells(doc, updates, 100)).toEqual([
      { sheet: 's1', cell: 'A1', text: '7' },
      { sheet: 's1', cell: 'B1', text: 'b' },
      { sheet: 's1', cell: 'A2', text: '=1+1' },
      { sheet: 's1', cell: 'B2', text: "'007" },
      { sheet: 's1', cell: 'C2', text: '=2' },
      { sheet: 's1', cell: 'A3', text: 'FALSE' },
      { sheet: other, cell: 'A1', text: 'TRUE' },
    ]);
    expect(touchedCells(doc, updates, 2).map((found) => found.cell)).toEqual(['A1', 'B1']);
    // The sheets follow the tabs.
    model.actions.moveSheet(other, 0);
    expect(touchedCells(doc, updates, 1)).toEqual([{ sheet: other, cell: 'A1', text: 'TRUE' }]);
  });

  test('counts only the part of a joined run that the update wrote', () => {
    const { doc, model } = open({}, seededDoc());
    model.actions.setCells('s1', [[1, 1, 'first']]);
    const updates = captured(doc, () => model.actions.setCells('s1', [[1, 2, 'second']]));
    expect(touchedCells(doc, updates, 10)).toEqual([{ sheet: 's1', cell: 'B1', text: 'second' }]);
  });

  test('leaves out cells that are cleared, written by another since, or in deleted rows and sheets', () => {
    const { doc, model } = open({}, seededDoc());
    const updates = captured(doc, () =>
      model.actions.setCells('s1', [
        [1, 1, 'cleared'],
        [2, 1, 'lost'],
        [3, 1, 'row goes'],
        [4, 1, 'kept'],
      ]),
    );
    let gone = '';
    updates.push(
      ...captured(doc, () => {
        gone = (model.actions.addSheet('Gone') as { sheet: string }).sheet;
        model.actions.setCells(gone, [[1, 1, 'sheet goes']]);
      }),
    );
    model.actions.setCells('s1', [
      [1, 1, null],
      [2, 1, 'theirs'],
    ]);
    model.actions.deleteRows('s1', 3, 3);
    model.actions.deleteSheet(gone);
    expect(touchedCells(doc, updates, 10)).toEqual([{ sheet: 's1', cell: 'A3', text: 'kept' }]);
  });

  test('creates no root, and passes over what the document does not hold', () => {
    const empty = new Y.Doc();
    const { doc, model } = open({}, seededDoc());
    const updates = captured(doc, () => model.actions.setCells('s1', [[1, 1, 'x']]));
    expect(touchedCells(empty, updates, 10)).toEqual([]);
    expect([...empty.share.keys()]).toEqual([]);

    const behind = seededDoc();
    const roots = [...behind.share.keys()];
    expect(touchedCells(behind, updates, 10)).toEqual([]);
    expect([...behind.share.keys()]).toEqual(roots);

    // A document that was only ever fed updates reads the same.
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    const held = [...copy.share.keys()];
    expect(touchedCells(copy, updates, 10)).toEqual([{ sheet: 's1', cell: 'A1', text: 'x' }]);
    expect([...copy.share.keys()]).toEqual(held);
  });

  test('passes over a stored null, which only a damaged document holds', () => {
    const { doc } = open({}, seededDoc());
    const updates = captured(doc, () => {
      const batch = new Y.Array<unknown>();
      (doc.getMap<Y.Map<unknown>>('sheets').get('s1')?.get('cells') as Y.Array<unknown>).push([batch]);
      batch.push([['r1:c1', null], ['r2:c1', 'kept']]);
    });
    expect(touchedCells(doc, updates, 10)).toEqual([{ sheet: 's1', cell: 'A2', text: 'kept' }]);
  });
});
