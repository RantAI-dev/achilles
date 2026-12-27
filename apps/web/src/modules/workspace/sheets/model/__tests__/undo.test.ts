import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { rootsOf } from '../bookMirror';
import { History } from '../undo';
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

  test('an undo that throws costs its own step and no older one', () => {
    const doc = seededDoc();
    const roots = rootsOf(doc);
    const history = new History(roots, 'mine');
    const press = (kind: 'undo' | 'redo') => void [...history.replay(kind)];
    // Each its own name: a value that somebody wrote over later is not taken back.
    for (const name of ['one', 'two', 'three']) {
      history.begin();
      doc.transact(() => roots.names.set(name, '1'), 'mine');
      history.end();
    }
    const left = () => [...roots.names.keys()];
    const { undo } = Y.UndoManager.prototype;
    // As Yjs throws (https://github.com/yjs/yjs/issues/858): the step is off the stack, its transaction open.
    Y.UndoManager.prototype.undo = function (this: Y.UndoManager) {
      return doc.transact(() => {
        this.undoStack.pop();
        throw new TypeError('collected');
      }, this);
    };
    try {
      expect(() => press('undo')).toThrow('collected');
    } finally {
      Y.UndoManager.prototype.undo = undo;
    }
    expect([left(), history.size('undo')]).toEqual([['one', 'two', 'three'], 1]);
    press('undo');
    expect(left()).toEqual(['one', 'three']);
    press('undo');
    expect([left(), history.can('undo')]).toEqual([['three'], false]);
    press('redo');
    press('redo');
    expect(left().sort()).toEqual(['one', 'three', 'two']);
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

  test('leaves a sheet its name when two people renamed it at once', () => {
    const { a, b, sync } = pair();
    const names = () => [a, b].map(({ model }) => model.raw.sheets.get('s1')?.name);
    const [before] = names();
    a.model.actions.renameSheet('s1', 'Budget');
    b.model.actions.renameSheet('s1', 'Costs');
    sync();
    const [shown] = names();
    (shown === 'Costs' ? b : a).model.undo();
    sync();
    expect(names()).toEqual([shown, shown]);
    a.model.actions.renameSheet('s1', 'Plan');
    a.model.undo();
    expect(names()[0]).toBe(shown);
    expect(before).not.toBe(shown);
  });

  test('takes back a defined name that is called name', () => {
    const doc = seededDoc();
    const history = new History(rootsOf(doc), 'mine');
    doc.transact(() => doc.getMap('names').set('name', '=1'), 'mine');
    expect([...history.replay('undo')]).toEqual([]);
    expect(doc.getMap('names').has('name')).toBe(false);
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

describe('actions through one object of oneStep', () => {
  const one = { top: 1, left: 1, bottom: 1, right: 1 };

  test('are one step to undo and redo', () => {
    const { model } = open();
    const step = model.oneStep();
    step.setCells('s1', [[1, 1, 5]]);
    step.setStyle('s1', one, { numFmt: '0.00' });
    const view = model.view('s1');
    const both = () => [view.cellAt(1, 1), view.styleAt(1, 1)?.numFmt];
    model.undo();
    expect([both(), model.canUndo]).toEqual([[undefined, undefined], false]);
    model.redo();
    expect([both(), model.canRedo]).toEqual([[5, '0.00'], false]);
  });

  test('keep what was written before a refused one, and nothing written leaves no step', () => {
    const { model } = open();
    model.oneStep().setCells('s1', [[0, 1, 'nowhere']]);
    expect(model.canUndo).toBe(false);
    const step = model.oneStep();
    expect(step.setCells('s1', [[1, 1, 'kept']])).toEqual({ done: true });
    expect(step.merge('s1', one)).toEqual({ refused: 'area' });
    expect(model.view('s1').cellAt(1, 1)).toBe('kept');
    model.undo();
    expect([model.view('s1').cellAt(1, 1), model.canUndo]).toEqual([undefined, false]);
  });

  test('are passed over together when another person wrote over both', () => {
    const { a, b, sync, cell } = pair();
    a.model.actions.setCells('s1', [[3, 1, 'older']]);
    const step = a.model.oneStep();
    step.setCells('s1', [[1, 1, 'first']]);
    step.setCells('s1', [[2, 1, 'second']]);
    sync();
    b.model.actions.setCells('s1', [[1, 1, null], [2, 1, null]]);
    sync();
    a.model.undo();
    expect([cell(a, 1, 1), cell(a, 2, 1), cell(a, 3, 1), a.model.canUndo]).toEqual([undefined, undefined, undefined, false]);
  });

  test('are one step also when one is split and the next waits', async () => {
    const { model } = open();
    const step = model.oneStep();
    const large = step.setCells('s1', Array.from({ length: 300 * 26 }, (_, i) => [Math.floor(i / 26) + 1, (i % 26) + 1, i] as [number, number, number]));
    const small = step.setCells('s1', [[1, 1, 'last']]);
    expect(small).toBeInstanceOf(Promise);
    await done(large);
    await done(small);
    await done(model.undo());
    expect([model.raw.sheets.get('s1')?.cells.size, model.canUndo]).toEqual([0, false]);
    await done(model.redo());
    expect([model.raw.sheets.get('s1')?.cells.size, model.view('s1').cellAt(1, 1), model.canRedo]).toEqual([7_800, 'last', false]);
  }, 60_000);

  test('are two steps around another action that comes in between', () => {
    const { model } = open();
    const step = model.oneStep();
    step.setCells('s1', [[1, 1, 'a']]);
    model.actions.setCells('s1', [[2, 1, 'b']]);
    step.setCells('s1', [[3, 1, 'c']]);
    const view = model.view('s1');
    const column = () => [1, 2, 3].map((row) => view.cellAt(row, 1));
    model.undo();
    expect(column()).toEqual(['a', 'b', undefined]);
    model.undo();
    model.undo();
    expect([column(), model.canUndo]).toEqual([[undefined, undefined, undefined], false]);
  });
});
