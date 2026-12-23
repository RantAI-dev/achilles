// Documents no good client writes: reading must not throw, and reads what the server would.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import type { RawChange, SheetModel } from '../types';
import { open, seededDoc } from './helpers';

const sheets = (doc: Y.Doc) => doc.getMap<unknown>('sheets');
const sheet = (doc: Y.Doc) => sheets(doc).get('s1') as Y.Map<unknown>;
const listOf = (doc: Y.Doc, key: string) => sheet(doc).get(key) as Y.Array<Y.Array<unknown>>;

/** Runs `damage` under a model that follows it, and on a copy read from the start. */
function both(damage: (doc: Y.Doc) => void, check: (model: SheetModel) => void): void {
  const doc = seededDoc();
  const { model } = open({}, doc);
  model.subscribe(() => {});
  damage(doc);
  check(model);
  check(open({}, doc).model);
}

const tabs = (model: SheetModel) => model.sheets().map((tab) => tab.id);

describe('an id that a batch and a batch inside it both hold', () => {
  /** The first batch of the rows of a new document holds these, `'r1'` also in a batch among them. */
  function nested(before: number, after: number) {
    const doc = seededDoc();
    const batch = listOf(doc, 'rows').get(0);
    const inner = new Y.Array<unknown>();
    batch.delete(0, batch.length);
    batch.push([...Array<string>(before).fill('r1'), inner, ...Array<string>(after).fill('r1')]);
    inner.push(['r1']);
    const { model } = open({}, doc);
    return { batch, rows: () => [model.view('s1').rowCount, model.view('s1').rowOf('r1')] };
  }

  test('counts once when the first place passes behind the inner batch', () => {
    const { batch, rows } = nested(1, 1);
    expect(rows()).toEqual([1, 1]);
    batch.delete(0, 1);
    expect(rows()).toEqual([1, 1]);
  });

  test('counts once when the first place passes before the inner batch', () => {
    const { batch, rows } = nested(0, 1);
    expect(rows()).toEqual([1, 1]);
    batch.insert(0, ['r1']);
    expect(rows()).toEqual([1, 1]);
  });
});

describe('a batch of deleted ids that is deleted', () => {
  /** A batch with `r1`, and a batch inside it with `r2`. */
  function flagged(doc: Y.Doc) {
    const list = listOf(doc, 'deletedRows');
    const batch = new Y.Array<unknown>();
    const inner = new Y.Array<unknown>();
    list.push([batch]);
    batch.push(['r1', inner]);
    inner.push(['r2']);
    return { list, batch };
  }
  const rows = (model: SheetModel) => [model.view('s1').rowCount, model.view('s1').rowOf('r1'), model.view('s1').rowOf('r2')];

  test('no longer counts, the batches inside it neither', () => {
    both(
      (doc) => flagged(doc).list.delete(0, 1),
      (model) => expect([rows(model), model.raw.sheets.get('s1')?.deletedRows]).toEqual([[1000, 1, 2], []]),
    );
  });

  test('also when it stands inside another', () => {
    both(
      (doc) => flagged(doc).batch.delete(1, 1),
      (model) => expect([rows(model), model.raw.sheets.get('s1')?.deletedRows]).toEqual([[999, null, 1], ['r1']]),
    );
  });
});

describe('a damaged document', () => {
  test('skips a sheet that is no map', () => {
    both(
      (doc) => {
        sheets(doc).set('x', 5);
        doc.getArray('order').push(['x']);
      },
      (model) => expect(tabs(model)).toEqual(['s1']),
    );
  });

  test('takes a sheet set and deleted in one transaction', () => {
    both(
      (doc) =>
        doc.transact(() => {
          sheets(doc).set('x', new Y.Map());
          sheets(doc).delete('x');
        }),
      (model) => expect(tabs(model)).toEqual(['s1']),
    );
  });

  test('reads batches no deeper than 32 levels inside a batch', () => {
    both(
      (doc) => {
        for (const key of ['rows', 'deletedRows']) {
          let batch = listOf(doc, key).length > 0 ? listOf(doc, key).get(0) : null;
          if (!batch) {
            batch = new Y.Array();
            listOf(doc, key).push([batch]);
          }
          batch.delete(0, batch.length);
          // One batch in the next: each holds an id, the deletions name the one three levels down.
          for (let level = 0; level < 2_000; level += 1) {
            const inner: Y.Array<unknown> = new Y.Array();
            const id = key === 'rows' ? `d${level}` : level === 3 ? 'd3' : level === 40 ? 'd4' : `n${level}`;
            batch.push([id, inner]);
            batch = inner;
          }
        }
      },
      (model) => {
        const view = model.view('s1');
        expect([view.rowCount, view.rowAt(4), view.rowOf('d32'), view.rowOf('d33')]).toEqual([32, 'd4', 32, null]);
      },
    );
  });

  test('passes over an entry whose key is no string', () => {
    both(
      (doc) => {
        const batch = new Y.Array<unknown>();
        listOf(doc, 'cells').push([batch]);
        batch.push([[5, 'x'], ['r1:c1', 1], ['r1:c1:extra', 2], 'no pair']);
      },
      (model) => {
        const view = model.view('s1');
        expect([view.cellAt(1, 1), view.usedArea()]).toEqual([1, { top: 1, left: 1, bottom: 1, right: 1 }]);
      },
    );
  });

  test('drops a merge that is no pair of corners', () => {
    both(
      (doc) => {
        const merges = sheet(doc).get('merges') as Y.Map<unknown>;
        merges.set('r1:c1', 5);
        merges.set('r3:c1:extra', 'r4:c2');
        merges.set('r6:c1', 'r7:c2:extra');
        merges.set('r9:c1', 'r9:c2');
      },
      (model) => expect(model.view('s1').merges).toEqual([{ top: 9, left: 1, bottom: 9, right: 2 }]),
    );
  });
});

describe('a value of the wrong type', () => {
  const wrong = [5000, true, null, ['x'], { x: 1 }, new Uint8Array([1])];

  test('in a field of a sheet reads as if it were not there', () => {
    for (const value of [...wrong, 'x', 1.5, -1, 1001]) {
      both(
        (doc) =>
          doc.transact(() => {
            const fields = typeof value === 'string' ? ['frozenRows', 'frozenCols'] : ['name', 'color', 'frozenRows', 'frozenCols'];
            for (const key of fields) sheet(doc).set(key, value);
          }),
        (model) => {
          const { name, color, frozenRows, frozenCols } = model.raw.sheets.get('s1') ?? {};
          expect([name, color, frozenRows, frozenCols]).toEqual([typeof value === 'string' ? 'Sheet1' : undefined, undefined, 0, 0]);
          expect(model.sheets()[0].name).toBe(typeof value === 'string' ? 'Sheet1' : 'Sheet');
        },
      );
    }
  });

  test('in the roots of the workbook is left out', () => {
    for (const value of [...wrong.filter((held) => Object.getPrototypeOf(held ?? '') !== Object.prototype), new Y.Map()]) {
      both(
        (doc) =>
          doc.transact(() => {
            const put = () => (value instanceof Y.Map ? new Y.Map() : value);
            doc.getMap('styles').set('st', put());
            doc.getMap('names').set('total', put());
            doc.getMap('settings').set('locale', put());
            doc.getMap('settings').set('timeZone', put());
          }),
        (model) => {
          const { styles, names, locale, timeZone } = model.raw;
          expect([[...styles.keys()], [...names.keys()], locale, timeZone]).toEqual([[], [], undefined, undefined]);
        },
      );
    }
  });
});

describe('a sheet replaced in the map of sheets', () => {
  function told(act: (doc: Y.Doc) => void): RawChange[] {
    const doc = seededDoc();
    const { model } = open({}, doc);
    const changes: RawChange[] = [];
    model.subscribe((next) => changes.push(...next));
    act(doc);
    return changes;
  }

  const replacement = (name: string) => (doc: Y.Doc) => {
    const next = new Y.Map<unknown>();
    doc.transact(() => {
      for (const key of ['rows', 'cols', 'deletedRows', 'deletedCols', 'rowProps', 'colProps', 'cells', 'cellStyles']) next.set(key, new Y.Array());
      next.set('merges', new Y.Map());
      next.set('name', name);
      sheets(doc).set('s1', next);
    });
  };

  test('is told as a change of the sheet', () => {
    expect(told(replacement('Sheet1'))).toEqual([{ kind: 'sheet', sheet: 's1' }]);
  });

  test('is told as a change of the book when its name changed', () => {
    expect(told(replacement('Again'))).toEqual([{ kind: 'book' }, { kind: 'sheet', sheet: 's1' }]);
  });

  test('is told when one of its types is replaced', () => {
    for (const key of ['cells', 'rows']) {
      expect(told((doc) => sheet(doc).set(key, new Y.Array()))).toEqual([{ kind: 'sheet', sheet: 's1' }]);
    }
    expect(told((doc) => sheet(doc).set('merges', new Y.Map()))).toEqual([{ kind: 'sheet', sheet: 's1' }]);
  });
});
