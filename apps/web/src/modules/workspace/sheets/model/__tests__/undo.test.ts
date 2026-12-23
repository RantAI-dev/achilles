import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { done, measure, open, seededDoc } from './helpers';
import { workbookOf } from './workbookOf';

/** Two people on one document; `sync` delivers both ways. */
function pair() {
  const a = open({}, seededDoc(10));
  const b = open({}, seededDoc(11));
  const sync = () => {
    Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(a.doc, Y.encodeStateVector(b.doc)), 'remote');
    Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(b.doc, Y.encodeStateVector(a.doc)), 'remote');
  };
  const cell = (of: typeof a, row = 1, col = 1) => of.model.view('s1').cellAt(row, col);
  return { a, b, sync, cell };
}

describe('undo and redo', () => {
  test('one action is one step', () => {
    const { model } = open();
    model.actions.setCells('s1', [[1, 1, 1], [1, 2, 2]]);
    model.actions.setCells('s1', [[1, 1, 3]]);
    const view = model.view('s1');
    model.undo();
    expect([view.cellAt(1, 1), view.cellAt(1, 2)]).toEqual([1, 2]);
    model.undo();
    expect([view.cellAt(1, 1), view.cellAt(1, 2)]).toEqual([undefined, undefined]);
    expect([model.canUndo, model.canRedo]).toEqual([false, true]);
    model.redo();
    model.redo();
    expect([view.cellAt(1, 1), view.cellAt(1, 2)]).toEqual([3, 2]);
    expect([model.canUndo, model.canRedo]).toEqual([true, false]);
  });

  test('a new action ends what could be redone', () => {
    const { model } = open();
    model.actions.setCells('s1', [[1, 1, 1]]);
    model.undo();
    model.actions.setCells('s1', [[1, 2, 2]]);
    expect(model.canRedo).toBe(false);
  });

  test('brings back the value before, also when another cleared it in between', () => {
    const { a, b, sync, cell } = pair();
    a.model.actions.setCells('s1', [[1, 1, 'before']]);
    a.model.actions.setCells('s1', [[1, 1, 'mine']]);
    sync();
    b.model.actions.setCells('s1', [[1, 1, null]]);
    sync();
    a.model.undo();
    sync();
    expect([cell(a), cell(b)]).toEqual(['before', 'before']);
  });

  test("leaves another person's newer value", () => {
    const { a, b, sync, cell } = pair();
    a.model.actions.setCells('s1', [[1, 1, 'before']]);
    a.model.actions.setCells('s1', [[1, 1, 'mine']]);
    sync();
    b.model.actions.setCells('s1', [[1, 1, 'theirs']]);
    sync();
    a.model.undo();
    sync();
    expect([cell(a), cell(b)]).toEqual(['theirs', 'theirs']);
    expect(workbookOf(a.model)).toEqual(workbookOf(b.model));
  });

  test('never takes back what another person did', () => {
    const { a, b, sync, cell } = pair();
    b.model.actions.setCells('s1', [[2, 2, 'theirs']]);
    sync();
    expect(a.model.canUndo).toBe(false);
    a.model.undo();
    expect(cell(a, 2, 2)).toBe('theirs');
  });

  test('passes over an action of which nothing is left, but not further', () => {
    const { a, b, sync, cell } = pair();
    a.model.actions.setCells('s1', [[1, 1, 'first']]);
    a.model.actions.setCells('s1', [[2, 1, 'second']]);
    a.model.actions.setCells('s1', [[3, 1, 'third']]);
    sync();
    b.model.actions.setCells('s1', [[3, 1, null]]);
    sync();
    a.model.undo();
    expect([cell(a, 1, 1), cell(a, 2, 1), cell(a, 3, 1)]).toEqual(['first', undefined, undefined]);
  });
});

describe('undo of a split action', () => {
  const paste = (value: string) =>
    Array.from({ length: 300 * 26 }, (_, i) => [Math.floor(i / 26) + 1, (i % 26) + 1, `${value}${i}`] as [number, number, string]);

  test('takes it back and puts it back in parts, each within rule W4', async () => {
    let pauses = 0;
    const { doc, model } = open({ pause: async () => void (pauses += 1) }, seededDoc());
    await done(model.actions.setCells('s1', paste('a')));
    const first = workbookOf(model);
    await done(model.actions.setCells('s1', paste('b')));
    const second = workbookOf(model);
    const found = measure(doc);

    pauses = 0;
    const undone = model.undo();
    expect(undone).toBeInstanceOf(Promise);
    await done(undone);
    expect(workbookOf(model)).toEqual(first);
    expect(pauses).toBeGreaterThan(10);
    await done(model.redo());
    expect(workbookOf(model)).toEqual(second);
    await done(model.undo());
    await done(model.undo());
    expect(model.raw.sheets.get('s1')?.cells.size).toBe(0);
    expect(model.canUndo).toBe(false);

    expect(found.items).toBeLessThanOrEqual(500);
    expect(found.bytes).toBeLessThanOrEqual(256 * 1024);
    expect(found.list).toBeLessThanOrEqual(2000);
  }, 60_000);

  test('waits its turn behind the action it undoes', async () => {
    const { model } = open();
    const pasted = model.actions.setCells('s1', paste('a'));
    const undone = model.undo();
    expect(undone).toBeInstanceOf(Promise);
    await done(pasted);
    await done(undone);
    expect(model.raw.sheets.get('s1')?.cells.size).toBe(0);
  }, 60_000);
});
