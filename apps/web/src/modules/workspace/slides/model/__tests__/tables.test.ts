// A table, its rows and columns, the frame that goes with them, and their limits.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import type { TableBox } from '../../deck';
import { createDeckModel } from '../createDeckModel';
import { elementOf } from './docOf';
import { modelOf, seededDoc, TEXT_ORIGIN, type Shared } from './modelOf';

const FRAME = [100, 200, 900, 600] as const;

function onSlide(doc = seededDoc()) {
  const made = modelOf(doc);
  const map = (id: string) => made.elementsOf('s1').get(id)!;
  const box = (id: string) => made.model.page('s1')!.elements.find((found) => found.id === id) as TableBox;
  const ids = (id: string, line: 'rows' | 'cols') => box(id)[line].map((track) => track.id);
  const sizes = (id: string, line: 'rows' | 'cols') => box(id)[line].map((track) => track.size);
  const stored = (id: string, key: 'rows' | 'cols' | 'cells') => map(id).get(key) as Y.Map<Shared>;
  /** A new table, as a step of its own. */
  const table = (rows = 2, cols = 3) => {
    const id = made.actions.addTable('s1', rows, cols, FRAME) as string;
    made.history.cut();
    return id;
  };
  return { ...made, map, box, ids, sizes, stored, table };
}

/** A table that came from elsewhere, with `deleted` more rows than it shows. */
function crafted(rows: number, cols: number, more: { deleted?: number; cells?: number } = {}): Y.Doc {
  const doc = seededDoc();
  const lines = (count: number, hidden: number, name: string) =>
    Object.fromEntries(
      Array.from({ length: count + hidden }, (_, at) => [`${name}${at}`, { pos: `V${String(at).padStart(4, '0')}1`, size: 10, ...(at < count ? {} : { deleted: true }) }]),
    );
  const cells = Object.fromEntries(Array.from({ length: more.cells ?? 0 }, (_, at) => [`r0:c0:n${at}`, {}]));
  const elements = doc.getMap<Shared>('pages').get('s1')!.get('elements') as Y.Map<Shared>;
  elements.set('t', elementOf({ kind: 'table', pos: 'z', frame: [...FRAME], rows: lines(rows, more.deleted ?? 0, 'r'), cols: lines(cols, 0, 'c'), cells }) as Shared);
  return doc;
}

/** Without the checker of the other tests, which reads the whole document for each update. */
const unchecked = (doc: Y.Doc) => createDeckModel(doc, { textOrigin: TEXT_ORIGIN });

describe('a new table', () => {
  test('rows and columns fill its frame, with an empty cell at every crossing, in one step', () => {
    const { model, actions, history, box, sizes, stored } = onSlide();
    const id = actions.addTable('s1', 2, 3, FRAME) as string;
    expect([box(id).kind, box(id).frame]).toEqual(['table', [100, 200, 900, 600]]);
    expect([sizes(id, 'rows'), sizes(id, 'cols')]).toEqual([[300, 300], [300, 300, 300]]);
    expect(stored(id, 'cells').size).toBe(6);
    expect(box(id).cells.map((cell) => [cell.row, cell.col, cell.bodies.length, cell.fill.type])).toEqual([
      [0, 0, 1, 'none'], [0, 1, 1, 'none'], [0, 2, 1, 'none'], [1, 0, 1, 'none'], [1, 1, 1, 'none'], [1, 2, 1, 'none'],
    ]);
    const key = box(id).cells[0].bodies[0].key!;
    expect(model.body({ page: 's1', element: id, cell: key })!.length).toBe(1);
    expect(model.page('s1')!.elements.at(-1)!.id).toBe(id);
    history.undo();
    expect(box(id)).toBeUndefined();
    history.redo();
    expect(box(id).cells).toHaveLength(6);
  });

  test('every cell has a thin grey line on each side, grey also where the master is dark', () => {
    const { doc, actions, box } = onSlide();
    const id = actions.addTable('s1', 2, 2, FRAME) as string;
    const grey = { type: 'solid', color: { hex: '#9e9e9e', alpha: 100_000 }, width: 12_700, dash: 'solid' };
    const lines = () => box(id).cells.flatMap((cell) => Object.values(cell.borders));
    expect([lines().length, lines()[0]]).toEqual([16, grey]);
    expect(lines().every((line) => JSON.stringify(line) === JSON.stringify(grey))).toBe(true);
    const master = doc.getMap<Shared>('pages').get('m')!;
    const colors = master.get('colors') as Record<string, string>;
    doc.transact(() => master.set('colors', { ...colors, dk1: '#FFFFFF', lt1: '#000000' }), 'remote');
    expect(lines()[0]).toEqual(grey);
  });

  test('what does not divide goes to the last row and column, and the frame holds their sum', () => {
    const { actions, box, sizes } = onSlide();
    const id = actions.addTable('s1', 3, 3, [0, 0, 1000, 2]) as string;
    expect([sizes(id, 'cols'), sizes(id, 'rows'), box(id).frame]).toEqual([[333, 333, 334], [1, 1, 1], [0, 0, 1000, 3]]);
  });

  test('numbers that are none write nothing, and more rows than a table holds are refused', () => {
    const { actions, sent } = onSlide();
    for (const [rows, cols] of [[0, 1], [1, 0], [1.5, 1], [Number.NaN, 1]]) expect(actions.addTable('s1', rows, cols, FRAME)).toBeNull();
    expect(actions.addTable('s1', 1, 1, [0, 0, Number.NaN, 1])).toBeNull();
    expect(actions.addTable('nothing', 1, 1, FRAME)).toBeNull();
    expect([actions.addTable('s1', 76, 1, FRAME), actions.addTable('s1', 1, 76, FRAME)]).toEqual([{ refused: 'table' }, { refused: 'table' }]);
    expect(sent).toHaveLength(0);
  });
});

describe('rows and columns', () => {
  test('new rows take the size of the one before, a cell each column and their room in the frame, in one step', () => {
    const { actions, history, box, ids, sizes, stored, table } = onSlide();
    const id = table();
    const [first, second] = ids(id, 'rows');
    actions.sizeRow('s1', id, first, 100);
    history.cut();
    const made = actions.insertRows('s1', id, second, 2) as string[];
    expect(ids(id, 'rows')).toEqual([first, ...made, second]);
    expect([sizes(id, 'rows'), box(id).frame]).toEqual([[100, 100, 100, 300], [100, 200, 900, 600]]);
    expect([stored(id, 'cells').size, box(id).cells.length]).toEqual([12, 12]);
    history.undo();
    expect([ids(id, 'rows'), box(id).frame]).toEqual([[first, second], [100, 200, 900, 400]]);
    // Only hidden: what another person typed into a new cell must still be there.
    expect([stored(id, 'rows').size, stored(id, 'cells').size]).toEqual([4, 12]);
    history.redo();
    expect(ids(id, 'rows')).toHaveLength(4);
  });

  test('a new column goes to the end, or first, and has no cell in a deleted row', () => {
    const { actions, box, ids, sizes, stored, table } = onSlide();
    const id = table();
    const [top] = ids(id, 'rows');
    actions.deleteRows('s1', id, [top]);
    const [last] = actions.insertCols('s1', id, null, 1) as string[];
    const [head] = actions.insertCols('s1', id, ids(id, 'cols')[0], 1) as string[];
    const cols = ids(id, 'cols');
    expect([cols[0], cols.at(-1), sizes(id, 'cols'), box(id).frame]).toEqual([head, last, [300, 300, 300, 300, 300], [100, 200, 1500, 300]]);
    // Six to start with, and one for each new column in the one row that is left.
    expect(stored(id, 'cells').size).toBe(8);
  });

  test('deleted ones are hidden and the frame shrinks; the last row or column stays', () => {
    const { actions, history, sent, box, ids, stored, table } = onSlide();
    const id = table();
    const rows = ids(id, 'rows');
    const cols = ids(id, 'cols');
    actions.deleteCols('s1', id, [cols[0], cols[2], 'nothing']);
    expect([ids(id, 'cols'), box(id).frame, stored(id, 'cols').size]).toEqual([[cols[1]], [100, 200, 300, 600], 3]);
    history.undo();
    expect(ids(id, 'cols')).toEqual(cols);
    history.cut();
    const written = sent.length;
    actions.deleteRows('s1', id, rows);
    actions.deleteCols('s1', id, cols);
    actions.deleteRows('s1', id, ['nothing']);
    expect([sent.length, ids(id, 'rows'), ids(id, 'cols')]).toEqual([written, rows, cols]);
  });

  test('a size changes one row or column and the frame with it', () => {
    const { actions, history, sent, box, ids, sizes, table } = onSlide();
    const id = table();
    const [row] = ids(id, 'rows');
    const [col] = ids(id, 'cols');
    actions.sizeCol('s1', id, col, 1000.6);
    expect([sizes(id, 'cols'), box(id).frame]).toEqual([[1001, 300, 300], [100, 200, 1601, 600]]);
    history.undo();
    expect([sizes(id, 'cols'), box(id).frame]).toEqual([[300, 300, 300], [100, 200, 900, 600]]);
    history.cut();
    const written = sent.length;
    actions.sizeRow('s1', id, row, 300);
    actions.sizeRow('s1', id, row, Number.NaN);
    actions.sizeRow('s1', id, 'nothing', 5);
    expect(sent.length).toBe(written);
    actions.sizeRow('s1', id, row, -5);
    expect(sizes(id, 'rows')).toEqual([1, 300]);
  });

  test('what names no table, row or number writes nothing', () => {
    const { actions, sent, ids, table } = onSlide();
    const id = table();
    const written = sent.length;
    const [row] = ids(id, 'rows');
    expect(actions.insertRows('s1', 'title', null, 1)).toEqual([]);
    expect(actions.insertRows('s1', id, 'nothing', 1)).toEqual([]);
    expect(actions.insertRows('s1', id, row, 0)).toEqual([]);
    expect(actions.insertCols('nothing', id, null, 1)).toEqual([]);
    actions.setHeaderRow('s1', 'title', true);
    actions.setHeaderRow('s1', id, false);
    expect(sent.length).toBe(written);
  });

  test('a header row is turned on and off', () => {
    const { actions, history, box, map, table } = onSlide();
    const id = table();
    actions.setHeaderRow('s1', id, true);
    expect(box(id).headerRow).toBe(true);
    history.cut();
    actions.setHeaderRow('s1', id, false);
    expect(map(id).has('headerRow')).toBe(false);
    history.undo();
    expect(box(id).headerRow).toBe(true);
  });

  test('a placeholder table gets a frame of its own when its size changes', () => {
    const doc = seededDoc();
    const elements = doc.getMap<Shared>('pages').get('s1')!.get('elements') as Y.Map<Shared>;
    const track = { pos: 'V', size: 10 };
    elements.set('t', elementOf({ kind: 'table', ph: ['object', 1], pos: 'z', rows: { r: track }, cols: { c: track }, cells: {} }) as Shared);
    const { actions, box, map } = onSlide(doc);
    const [x, y, w] = box('t').frame;
    actions.insertRows('s1', 't', null, 1);
    expect(map('t').get('frame')).toEqual([x, y, w, 20]);
  });
});

describe('a table pulled to another size', () => {
  const to = (id: string, frame: readonly [number, number, number, number]) => new Map([[id, { frame, rot: 0, flip: null }]]);

  test('keeps the share of each live row and column, and their sum is the frame, in one step', () => {
    const { actions, history, box, ids, sizes, map, table } = onSlide();
    const id = table(3, 3);
    const [a, b, c] = ids(id, 'cols');
    actions.sizeCol('s1', id, a, 100);
    actions.sizeCol('s1', id, b, 200);
    actions.sizeCol('s1', id, c, 600);
    actions.deleteRows('s1', id, [ids(id, 'rows')[1]]);
    history.cut();
    const hidden = () => [...(map(id).get('rows') as Y.Map<Shared>).values()].filter((row) => row.get('deleted') === true).map((row) => row.get('size'));
    actions.place('s1', to(id, [5, 6, 1000, 100]));
    expect([box(id).frame, sizes(id, 'cols'), sizes(id, 'rows'), hidden()]).toEqual([[5, 6, 1000, 100], [111, 222, 667], [50, 50], [200]]);
    history.undo();
    expect([box(id).frame, sizes(id, 'cols'), sizes(id, 'rows')]).toEqual([[100, 200, 900, 400], [100, 200, 600], [200, 200]]);
    history.redo();
    expect(sizes(id, 'cols')).toEqual([111, 222, 667]);
  });

  test('none goes under one, and the frame then holds their sum', () => {
    const { actions, box, sizes, table } = onSlide();
    const id = table(2, 3);
    actions.place('s1', to(id, [0, 0, 2, 600]));
    expect([box(id).frame, sizes(id, 'cols'), sizes(id, 'rows')]).toEqual([[0, 0, 3, 600], [1, 1, 1], [300, 300]]);
  });

  test('the frame is never past the largest length, also where the lines need more', () => {
    const MOST = 51_206_400;
    const doc = seededDoc();
    const elements = doc.getMap<Shared>('pages').get('s1')!.get('elements') as Y.Map<Shared>;
    const lines = Object.fromEntries([MOST, MOST, 1, 1, 1].map((size, at) => [`n${at}`, { pos: `V${at}1`, size }]));
    elements.set('t', elementOf({ kind: 'table', pos: 'z', frame: [...FRAME], rows: lines, cols: lines, cells: {} }) as Shared);
    const { actions, map, sizes } = onSlide(doc);
    actions.place('s1', to('t', [0, 0, MOST, MOST]));
    expect(map('t').get('frame')).toEqual([0, 0, MOST, MOST]);
    expect([sizes('t', 'cols').reduce((sum, size) => sum + size, 0), sizes('t', 'rows').length]).toEqual([MOST + 1, 5]);
  });

  test('a move writes the frame alone; a frame that did not fit is scaled from the sum of its lines', () => {
    const doc = seededDoc();
    const elements = doc.getMap<Shared>('pages').get('s1')!.get('elements') as Y.Map<Shared>;
    const rows = { r: { pos: 'V', size: 10 } };
    const cols = { c: { pos: 'V', size: 10 }, d: { pos: 'W', size: 30 } };
    elements.set('t', elementOf({ kind: 'table', pos: 'z', frame: [...FRAME], rows, cols, cells: {} }) as Shared);
    const { actions, box, sizes } = onSlide(doc);
    actions.place('s1', to('t', [0, 0, 900, 600]));
    expect([box('t').frame, sizes('t', 'cols'), sizes('t', 'rows')]).toEqual([[0, 0, 900, 600], [10, 30], [10]]);
    actions.place('s1', to('t', [0, 0, 100, 600]));
    expect([box('t').frame, sizes('t', 'cols'), sizes('t', 'rows')]).toEqual([[0, 0, 100, 600], [25, 75], [10]]);
  });

  test('also one that had its place from its layout', () => {
    const doc = seededDoc();
    const elements = doc.getMap<Shared>('pages').get('s1')!.get('elements') as Y.Map<Shared>;
    const track = { pos: 'V', size: 10 };
    elements.set('t', elementOf({ kind: 'table', ph: ['object', 1], pos: 'z', rows: { r: track }, cols: { c: track }, cells: {} }) as Shared);
    const { actions, box, sizes } = onSlide(doc);
    const [x, y, w, h] = box('t').frame;
    actions.place('s1', to('t', [x + 1, y, w, h]));
    expect([sizes('t', 'cols'), sizes('t', 'rows')]).toEqual([[10], [10]]);
    actions.place('s1', to('t', [x, y, w * 2, h]));
    expect([sizes('t', 'cols'), sizes('t', 'rows')]).toEqual([[w * 2], [10]]);
  });
});

describe('the look of a new row or column', () => {
  const solid = (c: string) => ({ type: 'solid' as const, color: { c } });
  /** The stored cell at a crossing, without the type of its body. */
  const cellOf = (cells: Y.Map<Shared>, row: string, col: string) => {
    const [, map] = [...cells].find(([key]) => key.startsWith(`${row}:${col}:`))!;
    const { body, ...held } = Object.fromEntries(map) as Record<string, unknown>;
    return { held, text: (body as Y.XmlFragment).toString() };
  };

  test('is that of the line whose size it takes, without its text or merge', () => {
    const { doc, actions, history, ids, stored, table } = onSlide();
    const id = table(2, 2);
    const [first, second] = ids(id, 'rows');
    const [a, b] = ids(id, 'cols');
    const at = (row: string, col: string) => ({ from: [row, col], to: [row, col] }) as const;
    actions.formatCells('s1', id, at(first, a), { fill: solid('accent1'), vAlign: 'bottom', inset: [1, 2, 3, 4], borderTop: null });
    actions.formatCells('s1', id, at(second, a), { fill: solid('accent2') });
    actions.merge('s1', id, { from: [first, a], to: [first, b] });
    const body = [...stored(id, 'cells')].find(([key]) => key.startsWith(`${first}:${a}:`))![1].get('body') as unknown as Y.XmlFragment;
    doc.transact(() => (body.get(0) as Y.XmlElement).insert(0, [new Y.XmlText('words')]), TEXT_ORIGIN);
    history.cut();

    const [row] = actions.insertRows('s1', id, second, 1) as string[];
    const old = cellOf(stored(id, 'cells'), first, a).held;
    const made = cellOf(stored(id, 'cells'), row, a);
    expect(made.held).toEqual({ fill: solid('accent1'), vAlign: 'bottom', inset: [1, 2, 3, 4], borderRight: old.borderRight, borderBottom: old.borderBottom, borderLeft: old.borderLeft });
    expect([old.spanTo === undefined, made.text]).toEqual([false, '<paragraph></paragraph>']);
    expect(Object.keys(cellOf(stored(id, 'cells'), row, b).held).sort()).toEqual(['borderBottom', 'borderLeft', 'borderRight', 'borderTop']);

    // To the end: the last one. First: the one after.
    const [end] = actions.insertRows('s1', id, null, 1) as string[];
    expect(cellOf(stored(id, 'cells'), end, a).held.fill).toEqual(solid('accent2'));
    const [head] = actions.insertRows('s1', id, first, 1) as string[];
    expect(cellOf(stored(id, 'cells'), head, a).held.fill).toEqual(solid('accent1'));
    const [col] = actions.insertCols('s1', id, b, 1) as string[];
    expect([cellOf(stored(id, 'cells'), first, col).held.fill, cellOf(stored(id, 'cells'), second, col).held.fill]).toEqual([solid('accent1'), solid('accent2')]);
  });

  test('takes each key from the lowest cell of the crossing that has it', () => {
    const doc = seededDoc();
    const elements = doc.getMap<Shared>('pages').get('s1')!.get('elements') as Y.Map<Shared>;
    const track = { pos: 'V', size: 10 };
    const cells = { 'r:c:b': { fill: solid('accent2'), vAlign: 'top' }, 'r:c:a': { fill: solid('accent3'), vAlign: 'centre' } };
    elements.set('t', elementOf({ kind: 'table', pos: 'z', frame: [...FRAME], rows: { r: track }, cols: { c: track }, cells }) as Shared);
    const { actions, stored } = onSlide(doc);
    const [row] = actions.insertRows('s1', 't', null, 1) as string[];
    expect(cellOf(stored('t', 'cells'), row, 'c').held).toEqual({ fill: solid('accent3'), vAlign: 'top' });
  });

  test('a new row inside a merge stays covered', () => {
    const { actions, box, ids, table } = onSlide();
    const id = table(3, 2);
    const rows = ids(id, 'rows');
    const [a] = ids(id, 'cols');
    actions.merge('s1', id, { from: [rows[0], a], to: [rows[2], a] });
    actions.insertRows('s1', id, rows[1], 1);
    expect(box(id).cells.filter((cell) => cell.col === 0).map((cell) => [cell.row, cell.rowSpan])).toEqual([[0, 4]]);
  });
});

describe('the limits of a table', () => {
  test('half of the rows that were left at the last count, given back by deleting and by undo', () => {
    const { model, actions, history, ids, table } = onSlide();
    const id = table(5, 1);
    model.noteSynced();
    expect(actions.insertRows('s1', id, null, 36)).toEqual({ refused: 'table' });
    const made = actions.insertRows('s1', id, null, 35) as string[];
    expect(made).toHaveLength(35);
    expect(actions.insertRows('s1', id, null, 1)).toEqual({ refused: 'table' });
    history.cut();
    actions.deleteRows('s1', id, made.slice(0, 2));
    expect(actions.insertRows('s1', id, null, 2)).toHaveLength(2);
    history.undo();
    history.undo();
    history.undo();
    expect(ids(id, 'rows')).toHaveLength(5);
    expect(actions.insertCols('s1', id, null, 38)).toEqual({ refused: 'table' });
    expect(actions.insertCols('s1', id, null, 37)).toHaveLength(37);
  });

  test('what is taken back after a new count is room once', () => {
    const { model, actions, history, table } = onSlide();
    const id = table(5, 1);
    actions.insertRows('s1', id, null, 30);
    model.noteSynced();
    history.undo();
    // Half of what 35 rows left, and the 30 that are gone again.
    expect(actions.insertRows('s1', id, null, 51)).toEqual({ refused: 'table' });
    expect(actions.insertRows('s1', id, null, 50)).toHaveLength(50);
  });

  test('a row that is deleted still counts as stored', () => {
    const model = unchecked(crafted(5, 1, { deleted: 290 }));
    expect(model.actions.insertRows('s1', 't', null, 3)).toEqual({ refused: 'table' });
    expect(model.actions.insertRows('s1', 't', null, 2)).toHaveLength(2);
    expect(model.actions.insertRows('s1', 't', null, 1)).toEqual({ refused: 'table' });
  });

  test('cells of a table are counted, also when a row would bring them', () => {
    const model = unchecked(crafted(1, 6, { cells: 9_990 }));
    expect(model.actions.insertRows('s1', 't', null, 1)).toEqual({ refused: 'table' });
    expect(model.actions.insertCols('s1', 't', null, 5)).toHaveLength(5);
    expect(model.actions.insertCols('s1', 't', null, 1)).toEqual({ refused: 'table' });
  });
});
