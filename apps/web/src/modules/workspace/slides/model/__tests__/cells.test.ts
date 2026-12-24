// What is done to the cells of a table: formats, merges and the cell to type into.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import type { TableBox } from '../../deck';
import type { CellArea } from '../actions';
import { readBody } from '../text';
import { bodyOf, elementOf, paragraphOf, type ParagraphData } from './docOf';
import { copyOf, modelOf, seededDoc, TEXT_ORIGIN, type Shared } from './modelOf';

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

const bodyIn = (cell: Y.Map<unknown>) => cell.get('body') as Y.XmlFragment;
/** Gives a cell these paragraphs, as typing or another program would. */
function write(cell: Y.Map<unknown>, ...data: (string | ParagraphData)[]): void {
  const body = bodyIn(cell);
  body.doc!.transact(() => {
    body.delete(0, body.length);
    body.insert(0, data.map((one) => paragraphOf(typeof one === 'string' ? { content: one ? [one] : [] } : one)));
  }, TEXT_ORIGIN);
}
/** The text of each paragraph of a cell. */
const lines = (cell: Y.Map<unknown>) =>
  readBody(bodyIn(cell)).map(({ items }) => items.map((item) => ('el' in item ? `<${item.el}>` : item.text)).join(''));
/** All that each cell holds: paragraphs with their attributes, texts with their marks, and `spanTo`. */
const held = (cells: Y.Map<Shared>) =>
  [...cells].map(([key, cell]) => [
    key,
    cell.get('spanTo'),
    bodyIn(cell as Y.Map<unknown>).toArray().map((paragraph) => {
      const element = paragraph as Y.XmlElement;
      return [element.getAttributes(), element.toArray().map((child) => (child instanceof Y.XmlText ? child.toDelta() : (child as Y.XmlElement).nodeName))];
    }),
  ]);
/** A paragraph with all a paragraph can carry. */
const RICH: ParagraphData = {
  attrs: { list: 'number', level: 1 as unknown as string, start: 3 as unknown as string, align: 'right' },
  content: [['bold', { bold: {} }], ['link', { link: { href: 'https://example.com/a' } }], { el: 'hardBreak' }, 'slide ', { el: 'slideNumber' }],
};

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
  test('the first cell of the area spans to the last', () => {
    const { model, actions, history, table, merges } = onSlide();
    const { id, area, at } = table();
    actions.merge('s1', id, area(1, 1, 0, 0));
    expect(merges(id)).toEqual(['00:2x2']);
    expect(at(0, 0).get('spanTo')).toEqual(area(1, 1).from);
    expect((model.page('s1')!.elements.at(-1) as TableBox).cells).toHaveLength(6);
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

describe('the texts of merged cells', () => {
  test('are joined in the first one by row, then column, and undo and redo bring every cell back', () => {
    const { actions, history, cells, table, merges } = onSlide();
    const { id, area, at } = table();
    write(at(0, 0), 'one');
    write(at(0, 1), 'two', '', 'three');
    write(at(1, 0), 'four');
    write(at(1, 1), RICH);
    const rich = readBody(bodyIn(at(1, 1)));
    history.cut();
    const before = held(cells(id));
    actions.merge('s1', id, area(1, 1, 0, 0));
    expect(lines(at(0, 0))).toEqual(['one', 'two', '', 'three', 'four', 'boldlink<hardBreak>slide <slideNumber>']);
    expect(readBody(bodyIn(at(0, 0))).at(-1)).toEqual(rich[0]);
    for (const [r, c] of [[0, 1], [1, 0], [1, 1]]) expect([bodyIn(at(r, c)).length, lines(at(r, c))]).toEqual([1, ['']]);
    const after = held(cells(id));
    history.undo();
    expect([merges(id), held(cells(id))]).toEqual([[], before]);
    history.redo();
    expect(held(cells(id))).toEqual(after);
    actions.unmerge('s1', id, area(0, 0));
    expect([lines(at(0, 0)).length, lines(at(1, 1))]).toEqual([6, ['']]);
  });

  test('an empty first cell gives no empty line at the top, and empty bodies are left out', () => {
    const { actions, history, cells, table } = onSlide();
    const { id, area, at } = table();
    write(at(0, 0), { attrs: { align: 'center', spaceBefore: 5 as unknown as string } });
    write(at(1, 0), { attrs: { list: 'bullet' }, content: ['first'] }, 'second');
    write(at(1, 1), { content: [{ el: 'hardBreak' }] });
    history.cut();
    const before = held(cells(id));
    actions.merge('s1', id, area(0, 0, 1, 1));
    expect(lines(at(0, 0))).toEqual(['first', 'second', '<hardBreak>']);
    expect((bodyIn(at(0, 0)).get(0) as Y.XmlElement).getAttributes()).toEqual({ list: 'bullet' });
    history.undo();
    expect(held(cells(id))).toEqual(before);
  });

  test('of several cells at a crossing follow their keys, and a missing first cell is made', () => {
    const lines2 = (name: string) => ({ [`${name}0`]: { pos: 'V', size: 10 }, [`${name}1`]: { pos: 'W', size: 10 } });
    const doc = seededDoc();
    const elements = doc.getMap<Shared>('pages').get('s1')!.get('elements') as Y.Map<Shared>;
    const cells = { 'r0:c1:b': {}, 'r0:c1:a': {}, 'r1:c1:a': {} };
    elements.set('t', elementOf({ kind: 'table', pos: 'z', frame: [...FRAME], rows: lines2('r'), cols: lines2('c'), cells }) as Shared);
    const stored = elements.get('t')!.get('cells') as Y.Map<Shared>;
    for (const [key, cell] of stored) (cell as Y.Map<unknown>).set('body', bodyOf([{ content: [key] }]));
    const made = onSlide(doc);
    made.actions.merge('s1', 't', { from: ['r0', 'c0'], to: ['r1', 'c1'] });
    const first = [...made.cells('t')].find(([key]) => key.startsWith('r0:c0:'))![1];
    expect(lines(first)).toEqual(['r0:c1:a', 'r0:c1:b', 'r1:c1:a']);
    expect(first.get('spanTo')).toEqual(['r1', 'c1']);

    const other = copyOf(doc);
    const bare = (other.getMap<Shared>('pages').get('s1')!.get('elements') as Y.Map<Shared>).get('t')!.get('cells') as Y.Map<Shared>;
    for (const key of [...bare.keys()]) bare.delete(key);
    bare.set('r0:c0:a', new Y.Map() as Shared);
    bare.set('r0:c1:a', new Y.Map(Object.entries({ body: bodyOf([{ content: ['stays'] }]) })) as Shared);
    // A cell that another program left without a body can be given none, so the texts stay.
    const again = onSlide(other);
    again.actions.merge('s1', 't', { from: ['r0', 'c0'], to: ['r0', 'c1'] });
    expect([again.cells('t').get('r0:c0:a')!.has('body'), lines(again.cells('t').get('r0:c1:a')!)]).toEqual([false, ['stays']]);
    expect(again.merges('t')).toEqual(['00:1x2']);
  });

  test('hidden under an earlier merge come along', () => {
    const { actions, table } = onSlide();
    const { id, area, at } = table();
    actions.merge('s1', id, area(1, 0, 1, 1));
    write(at(1, 1), 'hidden');
    write(at(2, 2), 'seen');
    actions.merge('s1', id, area(0, 0, 2, 2));
    expect([lines(at(0, 0)), lines(at(1, 1)), lines(at(2, 2))]).toEqual([['hidden', 'seen'], [''], ['']]);
  });

  test('where the covered cells hold none, nothing but the merge is written', () => {
    const { actions, history, sent, cells, table } = onSlide();
    const { id, area, at } = table();
    write(at(0, 0), 'alone');
    write(at(0, 1), { attrs: { align: 'right' } });
    history.cut();
    const written = sent.length;
    const before = held(cells(id)).slice(1);
    actions.merge('s1', id, area(0, 0, 1, 1));
    expect([sent.length - written, held(cells(id)).slice(1), lines(at(0, 0))]).toEqual([1, before, ['alone']]);
  });

  test('a join over the limit of paragraphs or of units refuses the whole merge', () => {
    const { actions, history, sent, table, merges } = onSlide();
    const { id, area, at } = table();
    write(at(0, 0), ...Array<string>(600).fill('a'));
    write(at(0, 1), ...Array<string>(401).fill('b'));
    write(at(1, 0), 'x'.repeat(20_000));
    write(at(1, 1), 'y'.repeat(12_768));
    history.cut();
    const state = () => [sent.length, history.manager.undoStack.length];
    const before = state();
    expect(actions.merge('s1', id, area(0, 0, 0, 1))).toEqual({ refused: 'text' });
    expect(actions.merge('s1', id, area(1, 0, 1, 1))).toEqual({ refused: 'text' });
    expect([state(), merges(id)]).toEqual([before, []]);
    write(at(0, 1), ...Array<string>(400).fill('b'));
    write(at(1, 1), 'y'.repeat(12_767));
    expect(actions.merge('s1', id, area(0, 0, 0, 1))).toBeUndefined();
    expect(actions.merge('s1', id, area(1, 0, 1, 1))).toBeUndefined();
    expect([lines(at(0, 0)).length, lines(at(1, 0)).length]).toEqual([1000, 2]);
  });

  test('many go in several transactions of at most 500 places, and are one step', () => {
    const { doc, actions, history, cells, table } = onSlide();
    const { id, area, at } = table();
    write(at(0, 0), 'top');
    write(at(0, 1), ...Array<string>(450).fill('b'));
    write(at(1, 0), ...Array<string>(450).fill('c'));
    history.cut();
    const before = held(cells(id));
    let [seen, most] = [1, 0];
    doc.on('afterTransaction', () => {
      most = Math.max(most, Math.abs(bodyIn(at(0, 0)).length - seen));
      seen = bodyIn(at(0, 0)).length;
    });
    actions.merge('s1', id, area(0, 0, 1, 1));
    expect([seen, most <= 500]).toEqual([901, true]);
    history.undo();
    expect([most <= 500, held(cells(id))]).toEqual([true, before]);
  });

  test('what another types at the same time survives in the first paragraph and is lost in a further one', () => {
    const one = onSlide();
    const { id, area, at } = one.table();
    write(at(0, 1), 'near', 'far');
    const two = onSlide(copyOf(one.doc));
    const theirs = [...two.cells(id)].find(([key]) => key.startsWith(area(0, 1).from.join(':')))![1];
    const first = [...two.cells(id)].find(([key]) => key.startsWith(area(0, 0).from.join(':')))![1];
    one.actions.merge('s1', id, area(0, 0, 0, 1));
    two.doc.transact(() => {
      const [near, far] = bodyIn(theirs).toArray() as Y.XmlElement[];
      (near.get(0) as Y.XmlText).insert(4, ' typed');
      (far.get(0) as Y.XmlText).insert(3, ' gone');
      (bodyIn(first).get(0) as Y.XmlElement).insert(0, [new Y.XmlText('seen')]);
    }, TEXT_ORIGIN);
    Y.applyUpdate(one.doc, Y.encodeStateAsUpdate(two.doc, Y.encodeStateVector(one.doc)), 'remote');
    Y.applyUpdate(two.doc, Y.encodeStateAsUpdate(one.doc, Y.encodeStateVector(two.doc)), 'remote');
    expect(held(two.cells(id))).toEqual(held(one.cells(id)));
    expect([lines(at(0, 1)), bodyIn(at(0, 1)).length]).toEqual([[' typed'], 1]);
    const joined = lines(at(0, 0));
    expect([joined.length, joined[0].includes('seen'), joined[0].includes('near'), joined[1]]).toEqual([2, true, true, 'far']);
  });
});

describe('emptying cells, and formats of several areas at once', () => {
  test('the texts of the shown cells go in one step, the paragraph and its look stay', () => {
    const { actions, history, cells, table } = onSlide();
    const { id, area, at } = table();
    write(at(0, 0), { attrs: { align: 'right' }, content: ['one'] }, 'two');
    write(at(0, 1), RICH);
    write(at(1, 0), 'stays');
    history.cut();
    const before = held(cells(id));
    actions.emptyCells('s1', id, area(0, 0, 0, 1));
    expect([lines(at(0, 0)), lines(at(0, 1)), lines(at(1, 0))]).toEqual([[''], [''], ['stays']]);
    expect((bodyIn(at(0, 0)).get(0) as Y.XmlElement).getAttributes()).toEqual({ align: 'right' });
    history.undo();
    expect(held(cells(id))).toEqual(before);
  });

  test('what a merge covers is not emptied, and empty cells write nothing', () => {
    const { actions, history, sent, table } = onSlide();
    const { id, area, at } = table();
    actions.merge('s1', id, area(0, 0, 0, 1));
    write(at(0, 1), 'hidden');
    history.cut();
    const written = sent.length;
    actions.emptyCells('s1', id, area(0, 0, 0, 2));
    expect([sent.length, lines(at(0, 1))]).toEqual([written, ['hidden']]);
  });

  test('every area takes its own format, in one step', () => {
    const { actions, history, table, filled } = onSlide();
    const { id, area } = table();
    actions.formatParts('s1', id, [[area(0, 0), { fill: solid('accent1') }], [area(2, 2), { fill: solid('accent2') }]]);
    expect(filled(id)).toEqual(['00', '22']);
    history.undo();
    expect(filled(id)).toEqual([]);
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
