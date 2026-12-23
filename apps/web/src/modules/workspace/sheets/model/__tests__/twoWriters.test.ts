import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { done, open, seededDoc } from './helpers';
import { workbookOf } from './workbookOf';

/** Gives each document what the other has and it does not. */
function sync(a: Y.Doc, b: Y.Doc): void {
  const toB = Y.encodeStateAsUpdate(a, Y.encodeStateVector(b));
  const toA = Y.encodeStateAsUpdate(b, Y.encodeStateVector(a));
  Y.applyUpdate(b, toB, 'remote');
  Y.applyUpdate(a, toA, 'remote');
}

function pair(docs: [Y.Doc, Y.Doc] = [seededDoc(11), seededDoc(12)]) {
  const a = open({}, docs[0]);
  const b = open({}, docs[1]);
  const meet = () => {
    sync(a.doc, b.doc);
    expect(workbookOf(a.model)).toEqual(workbookOf(b.model));
  };
  return { a, b, meet };
}

describe('two writers', () => {
  test('both start an empty document offline and end with one seed and both cells', () => {
    const { a, b, meet } = pair([new Y.Doc(), new Y.Doc()]);
    a.model.actions.setCells('s1', [[1, 1, 'a']]);
    b.model.actions.setCells('s1', [[2, 1, 'b']]);
    meet();
    const view = a.model.view('s1');
    expect([a.model.raw.order, view.rowCount, view.colCount]).toEqual([['s1'], 1_000, 26]);
    expect([view.cellAt(1, 1), view.cellAt(2, 1)]).toEqual(['a', 'b']);
  });

  test('cells stay with their rows when the other inserts above them', () => {
    const { a, b, meet } = pair();
    a.model.actions.insertRows('s1', 1, 2);
    b.model.actions.setCells('s1', [[1, 1, 'was first']]);
    meet();
    expect(a.model.view('s1').cellAt(3, 1)).toBe('was first');
  });

  test('a write into a row the other deleted comes back when the deletion is undone', () => {
    const { a, b, meet } = pair();
    a.model.actions.deleteRows('s1', 2, 2);
    b.model.actions.setCells('s1', [[2, 1, 'late']]);
    meet();
    expect(b.model.view('s1').rowCount).toBe(999);
    expect(b.model.view('s1').usedArea()).toBeNull();
    a.model.undo();
    meet();
    expect(b.model.view('s1').cellAt(2, 1)).toBe('late');
  });

  test('the same style chosen by both is one entry, and sheets of both stand', () => {
    const { a, b, meet } = pair();
    for (const { model } of [a, b]) model.actions.setStyle('s1', { top: 1, left: 1, bottom: 1, right: 1 }, { bold: true });
    a.model.actions.addSheet('A');
    b.model.actions.addSheet('B');
    meet();
    expect(a.model.raw.styles.size).toBe(1);
    expect(a.model.sheets().map((tab) => tab.name).sort()).toEqual(['A', 'B', 'Sheet1']);
  });

  test('a cut and paste in parts keeps its place when the other inserts rows between two of them', async () => {
    const other = seededDoc(12);
    const own = seededDoc(11);
    const b = open({}, other);
    let armed = false;
    let pauses = 0;
    const a = open(
      {
        pause: async () => {
          if (!armed) return;
          pauses += 1;
          if (pauses > 1) return;
          sync(own, other);
          b.model.actions.insertRows('s1', 1, 1);
          sync(own, other);
        },
      },
      own,
    );
    await done(a.model.actions.setCells('s1', Array.from({ length: 5_200 }, (_, i) => [Math.floor(i / 26) + 1, (i % 26) + 1, i] as const)));
    armed = true;
    await done(a.model.actions.moveCells('s1', { top: 1, left: 1, bottom: 200, right: 26 }, 's1', 501, 1));
    expect(pauses).toBeGreaterThan(1);
    const view = a.model.view('s1');
    expect([view.cellAt(2, 1), view.cellAt(502, 1), view.cellAt(701, 26)]).toEqual([undefined, 0, 5_199]);
    sync(own, other);
    expect(workbookOf(a.model)).toEqual(workbookOf(b.model));
  });
});
