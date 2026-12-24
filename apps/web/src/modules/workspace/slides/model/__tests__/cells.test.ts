// What is done to the cells of a table: formats, merges and the cell to type into.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import type { TableBox } from '../../deck';
import type { CellArea } from '../actions';
import { elementOf } from './docOf';
import { modelOf, seededDoc, TEXT_ORIGIN, type Shared } from './modelOf';

const FRAME = [0, 0, 900, 900] as const;
const solid = (c: string) => ({ type: 'solid' as const, color: { c } });
const line = { type: 'solid' as const, color: { c: 'tx1' }, width: 12_700 };

function onSlide(doc = seededDoc()) {
  const made = modelOf(doc);
  const box = (id: string) => made.model.page('s1')!.elements.find((found) => found.id === id) as TableBox;
  const cells = (id: string) => made.elementsOf('s1').get(id)!.get('cells') as Y.Map<Shared>;
  /** A new table as a step of its own, and the areas of it by places. */
  const table = (rows = 3, cols = 3) => {
    const id = made.actions.addTable('s1', rows, cols, FRAME) as string;
    made.history.cut();
    const area = (r1: number, c1: number, r2 = r1, c2 = c1): CellArea => ({
      from: [box(id).rows[r1].id, box(id).cols[c1].id],
      to: [box(id).rows[r2].id, box(id).cols[c2].id],
    });
    /** The cell stored at a place, the only one there. */
    const at = (r: number, c: number) => [...cells(id)].find(([key]) => key.startsWith(`${area(r, c).from.join(':')}:`))![1];
    return { id, area, at };
  };
  /** The places that are filled, and the merges, as they are shown. */
  const filled = (id: string) => box(id).cells.filter((cell) => cell.fill.type !== 'none').map((cell) => `${cell.row}${cell.col}`);
  const merges = (id: string) =>
    box(id).cells.filter((cell) => cell.rowSpan > 1 || cell.colSpan > 1).map((cell) => `${cell.row}${cell.col}:${cell.rowSpan}x${cell.colSpan}`);
  return { ...made, box, cells, table, filled, merges };
}

/** A table of one row and column with these cells at its crossing. */
function crafted(cells: Record<string, Record<string, unknown>>): Y.Doc {
  const doc = seededDoc();
  const elements = doc.getMap<Shared>('pages').get('s1')!.get('elements') as Y.Map<Shared>;
  const track = { pos: 'V', size: 10 };
  elements.set('t', elementOf({ kind: 'table', pos: 'z', frame: [...FRAME], rows: { r: track }, cols: { c: track }, cells }) as Shared);
  return doc;
}
const ONLY: CellArea = { from: ['r', 'c'], to: ['r', 'c'] };

describe('the format of cells', () => {
  test('every crossing of the area takes it, from either corner to the other, in one step', () => {
    const { actions, history, table, filled } = onSlide();
    const { id, area } = table();
    const { from, to } = area(1, 1, 0, 0);
    actions.formatCells('s1', id, { from, to }, { fill: solid('accent1') });
    expect(filled(id)).toEqual(['00', '01', '10', '11']);
    history.undo();
    expect(filled(id)).toEqual([]);
    history.redo();
    expect(filled(id)).toHaveLength(4);
  });

  test('every key is set and `null` deletes it', () => {
    const { actions, table } = onSlide();
    const { id, area, at } = table();
    const format = { fill: solid('accent2'), vAlign: 'bottom', inset: [1, 2, 3, 4], borderTop: line, borderRight: line, borderBottom: line, borderLeft: line } as const;
    actions.formatCells('s1', id, area(2, 2), format);
    expect(Object.fromEntries([...at(2, 2)].filter(([key]) => key !== 'body'))).toEqual(format as unknown as Record<string, Y.Map<unknown>>);
    actions.formatCells('s1', id, area(2, 2), { fill: null, vAlign: null, inset: null, borderTop: null, borderRight: null, borderBottom: null, borderLeft: null });
    expect([...at(2, 2).keys()]).toEqual(['body']);
  });

  test('the same format, values that are none and areas that are not there write nothing', () => {
    const { actions, history, sent, table } = onSlide();
    const { id, area } = table();
    actions.formatCells('s1', id, area(0, 0), { fill: solid('accent1') });
    history.cut();
    const written = sent.length;
    actions.formatCells('s1', id, area(0, 0), { fill: solid('accent1') });
    actions.formatCells('s1', id, area(1, 1), { fill: null, inset: null });
    actions.formatCells('s1', id, area(1, 1), { vAlign: 'centre' as 'middle', inset: [1, 2, 3, -4] });
    actions.formatCells('s1', id, { from: area(0, 0).from, to: ['nothing', 'nothing'] }, { vAlign: 'top' });
    actions.formatCells('s1', 'title', area(0, 0), { vAlign: 'top' });
    const gone = area(2, 2);
    expect(sent.length).toBe(written);
    actions.deleteRows('s1', id, [gone.from[0]]);
    const after = sent.length;
    actions.formatCells('s1', id, gone, { vAlign: 'top' });
    expect(sent.length).toBe(after);
  });

  test('a missing cell is made first, outside what undo takes back', () => {
    const { actions, history, cells, box } = onSlide(crafted({}));
    actions.formatCells('s1', 't', ONLY, { fill: solid('accent1') });
    expect([cells('t').size, box('t').cells[0].fill.type, box('t').cells[0].bodies[0].paragraphs.length]).toEqual([1, 'solid', 1]);
    history.undo();
    expect([cells('t').size, box('t').cells[0].fill.type, history.canUndo]).toEqual([1, 'none', false]);
  });

  test('of several cells at one crossing the lowest takes it, and clearing clears all of them', () => {
    const { actions, cells } = onSlide(crafted({ 'r:c:b': { fill: solid('accent2') }, 'r:c:a': {} }));
    const fills = () => ['a', 'b'].map((nonce) => cells('t').get(`r:c:${nonce}`)!.get('fill'));
    actions.formatCells('s1', 't', ONLY, { fill: solid('accent3') });
    expect(fills()).toEqual([solid('accent3'), solid('accent2')]);
    actions.formatCells('s1', 't', ONLY, { fill: null });
    expect(fills()).toEqual([undefined, undefined]);
  });

  test('a large area goes in transactions of at most 500 places each, and undo keeps to that', () => {
    const { doc, actions, history, table, filled } = onSlide();
    const { id, area } = table(20, 20);
    let largest = 0;
    let places = 0;
    doc.on('afterTransaction', (transaction: Y.Transaction) => {
      const here = [...transaction.changed.values()].reduce((sum, keys) => sum + keys.size, 0);
      largest = Math.max(largest, here);
      places += here;
    });
    actions.formatCells('s1', id, area(0, 0, 19, 19), { fill: solid('accent1'), vAlign: 'middle' });
    expect([places, largest]).toEqual([800, 500]);
    history.undo();
    expect([places, largest, filled(id).length]).toEqual([1600, 500, 0]);
    history.redo();
    expect([places, largest, filled(id).length]).toEqual([2400, 500, 400]);
  });
});

describe('merges', () => {
  test('the first cell of the area spans to the last, and what the others hold stays', () => {
    const { model, doc, actions, history, table, merges } = onSlide();
    const { id, area, at } = table();
    const covered = at(1, 1).get('body') as Y.XmlFragment;
    doc.transact(() => (covered.get(0) as Y.XmlElement).insert(0, [new Y.XmlText('kept')]), TEXT_ORIGIN);
    history.cut();
    actions.merge('s1', id, area(1, 1, 0, 0));
    expect(merges(id)).toEqual(['00:2x2']);
    expect(at(0, 0).get('spanTo')).toEqual(area(1, 1).from);
    expect((model.page('s1')!.elements.at(-1) as TableBox).cells).toHaveLength(6);
    expect(covered.toString()).toContain('kept');
    history.undo();
    expect(merges(id)).toEqual([]);
  });

  test('one cell, or what is merged so already, writes nothing', () => {
    const { actions, history, sent, table } = onSlide();
    const { id, area } = table();
    actions.merge('s1', id, area(0, 0, 0, 1));
    history.cut();
    const written = sent.length;
    actions.merge('s1', id, area(2, 2));
    actions.merge('s1', id, area(0, 1, 0, 0));
    actions.unmerge('s1', id, area(2, 0, 2, 2));
    expect(sent.length).toBe(written);
  });

  test('a new merge takes the place of every one it touches', () => {
    const { actions, history, table, merges } = onSlide();
    const { id, area, at } = table();
    actions.merge('s1', id, area(0, 0, 1, 1));
    actions.merge('s1', id, area(2, 0, 2, 1));
    history.cut();
    actions.merge('s1', id, area(1, 1, 2, 2));
    expect(merges(id)).toEqual(['11:2x2']);
    expect([at(0, 0).has('spanTo'), at(2, 0).has('spanTo')]).toEqual([false, false]);
    history.undo();
    expect(merges(id)).toEqual(['00:2x2', '20:1x2']);
  });

  test('unmerge ends every merge that the area touches, and no other', () => {
    const { actions, table, merges } = onSlide();
    const { id, area } = table(4, 4);
    actions.merge('s1', id, area(0, 0, 1, 1));
    actions.merge('s1', id, area(2, 2, 3, 3));
    actions.merge('s1', id, area(0, 2, 0, 3));
    actions.unmerge('s1', id, area(1, 1));
    expect(merges(id)).toEqual(['02:1x2', '22:2x2']);
    actions.unmerge('s1', id, area(0, 3, 3, 3));
    expect(merges(id)).toEqual([]);
  });

  test('a merge whose end was deleted is found where it is shown', () => {
    const { actions, table, merges, box } = onSlide();
    const { id, area } = table();
    actions.merge('s1', id, area(0, 0, 2, 0));
    actions.deleteRows('s1', id, [box(id).rows[2].id]);
    expect(merges(id)).toEqual(['00:2x1']);
    actions.unmerge('s1', id, area(1, 0));
    expect(merges(id)).toEqual([]);
  });

  test('one whose end lies before any live line, as only another program writes it, is taken away', () => {
    const doc = seededDoc();
    const elements = doc.getMap<Shared>('pages').get('s1')!.get('elements') as Y.Map<Shared>;
    const lines = (name: string) => ({ [`${name}0`]: { pos: 'U', size: 10, deleted: true }, [`${name}1`]: { pos: 'V', size: 10 }, [`${name}2`]: { pos: 'W', size: 10 } });
    const cells = { 'r1:c1:a': { spanTo: ['r0', 'c2'] }, 'r2:c1:a': { spanTo: ['r2', 'c0'] }, 'r2:c2:a': { spanTo: ['r1', 'c2'] } };
    elements.set('t', elementOf({ kind: 'table', pos: 'z', frame: [...FRAME], rows: lines('r'), cols: lines('c'), cells }) as Shared);
    const { actions, cells: stored } = onSlide(doc);
    const spans = () => [...stored('t').values()].filter((map) => map.has('spanTo')).length;
    actions.unmerge('s1', 't', { from: ['r1', 'c1'], to: ['r1', 'c1'] });
    expect(spans()).toBe(2);
    actions.unmerge('s1', 't', { from: ['r2', 'c1'], to: ['r2', 'c2'] });
    expect(spans()).toBe(0);
  });

  test('a missing first cell is made for the merge', () => {
    const doc = crafted({});
    const elements = doc.getMap<Shared>('pages').get('s1')!.get('elements') as Y.Map<Shared>;
    (elements.get('t')!.get('cols') as Y.Map<unknown>).set('d', new Y.Map(Object.entries({ pos: 'W', size: 10 })));
    const { actions, cells, merges } = onSlide(doc);
    actions.merge('s1', 't', { from: ['r', 'c'], to: ['r', 'd'] });
    expect([cells('t').size, merges('t')]).toEqual([1, ['00:1x2']]);
  });
});

describe('the cell to type into', () => {
  test('is the lowest one at the crossing, and nothing is written', () => {
    const { actions, history, sent } = onSlide(crafted({ 'r:c:b': {}, 'r:c:a': {} }));
    expect(actions.cellForTyping('s1', 't', 'r', 'c')).toBe('r:c:a');
    expect([sent.length, history.canUndo]).toEqual([0, false]);
  });

  test('is made where none is, outside what undo takes back', () => {
    const { model, actions, history, cells } = onSlide(crafted({}));
    const key = actions.cellForTyping('s1', 't', 'r', 'c') as string;
    expect([key.startsWith('r:c:'), cells('t').size, history.canUndo]).toEqual([true, 1, false]);
    expect(model.body({ page: 's1', element: 't', cell: key })!.length).toBe(1);
    expect(actions.cellForTyping('s1', 't', 'r', 'c')).toBe(key);
  });

  test('of a covered cell is the one of the cell that covers it on the screen', () => {
    const doc = seededDoc();
    const elements = doc.getMap<Shared>('pages').get('s1')!.get('elements') as Y.Map<Shared>;
    const lines = (name: string) => ({ [`${name}0`]: { pos: 'V', size: 10 }, [`${name}1`]: { pos: 'W', size: 10 } });
    // The second merge would cover what the first one covers, so the reader leaves it out (R8).
    const cells = { 'r0:c1:a': { spanTo: ['r1', 'c1'] }, 'r1:c0:a': { spanTo: ['r1', 'c1'] } };
    elements.set('t', elementOf({ kind: 'table', pos: 'z', frame: [...FRAME], rows: lines('r'), cols: lines('c'), cells }) as Shared);
    const { actions, sent } = onSlide(doc);
    expect(actions.cellForTyping('s1', 't', 'r1', 'c1')).toBe('r0:c1:a');
    expect(actions.cellForTyping('s1', 't', 'r1', 'c0')).toBe('r1:c0:a');
    expect(sent).toHaveLength(0);
  });

  test('none for what is not there', () => {
    const { actions, sent } = onSlide(crafted({}));
    expect(actions.cellForTyping('s1', 't', 'r', 'nothing')).toBeNull();
    expect(actions.cellForTyping('s1', 'title', 'r', 'c')).toBeNull();
    expect(sent).toHaveLength(0);
  });
});
