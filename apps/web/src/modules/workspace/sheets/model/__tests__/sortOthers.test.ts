// What another person does while a large sort is being written, between two of its updates.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import type { Area, SheetModel, StoredCell } from '../types';
import { done, open, seededDoc } from './helpers';

const ROWS = 200;
const COLS = 26;
const all: Area = { top: 1, left: 1, bottom: ROWS, right: COLS };
/** Each row gets what the one below it had, the last what the first had: written from the top. */
const order = Array.from({ length: ROWS }, (_, i) => (i + 1) % ROWS);
const nameOf = (row: number, col: number) => `${row}/${col}`;

/** What another person does, in their own page. */
async function other(doc: Y.Doc, act: (model: SheetModel) => unknown): Promise<void> {
  const replica = new Y.Doc();
  Y.applyUpdate(replica, Y.encodeStateAsUpdate(doc));
  const { model } = open({}, replica);
  await act(model);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(replica, Y.encodeStateVector(doc)), 'remote');
}

/** A sheet of texts that name their first place, sorted with `act` done at the first pause. */
async function interrupted(act: (model: SheetModel) => unknown) {
  const doc = seededDoc();
  let armed = false;
  let fired = false;
  const { model } = open(
    {
      pause: async () => {
        if (!armed) return;
        armed = false;
        fired = true;
        await other(doc, act);
      },
    },
    doc,
  );
  await done(
    model.actions.setCells(
      's1',
      Array.from({ length: ROWS * COLS }, (_, i): [number, number, string] => {
        const [row, col] = [Math.floor(i / COLS) + 1, (i % COLS) + 1];
        return [row, col, nameOf(row, col)];
      }),
    ),
  );
  const sort = async () => {
    armed = true;
    const result = await model.actions.sortRows('s1', all, order);
    expect(fired).toBe(true);
    return result;
  };
  return { model, doc, sort };
}

const cell = (model: SheetModel, row: number, col: number) => model.view('s1').cellAt(row, col);
const rowOf = (model: SheetModel, row: number): (StoredCell | undefined)[] => Array.from({ length: COLS }, (_, i) => cell(model, row, i + 1));
const named = (row: number) => Array.from({ length: COLS }, (_, i) => nameOf(row, i + 1));
/** The first column, without the number of the column: which row stands where. */
const rowsNow = (model: SheetModel) =>
  Array.from({ length: model.view('s1').rowCount }, (_, i) => cell(model, i + 1, 1))
    .filter((value) => value !== undefined)
    .map((value) => String(value).split('/')[0]);
const numbers = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => String(from + i));

/** Early rows are written by the first pause, late ones are not. */
async function writtenAtTheFirstPause(): Promise<void> {
  let seen: (StoredCell | undefined)[] = [];
  const { sort } = await interrupted((theirs) => void (seen = [cell(theirs, 1, 1), cell(theirs, 100, 1)]));
  await sort();
  expect(seen).toEqual(['2/1', '100/1']);
}

describe('what another person does while a sort is written', () => {
  test('the first pause comes after some rows and before the rest', writtenAtTheFirstPause);

  test('an edit of a row that is not yet written goes with its row', async () => {
    // Row 100 ends at place 99.
    const { model, sort } = await interrupted((theirs) => theirs.actions.setCells('s1', [[100, 3, 'theirs']]));
    expect(await sort()).toEqual({ done: true });
    expect(cell(model, 99, 3)).toBe('theirs');
    expect(cell(model, 100, 3)).toBe('101/3');
    expect(rowsNow(model)).toEqual([...numbers(2, ROWS), '1']);
  });

  test('an edit of a row whose values were already taken goes with its row too', async () => {
    // What each place got so far came from the row below: the last of those is still where it was.
    let edited = 0;
    const { model, sort } = await interrupted((theirs) => {
      for (edited = 1; cell(theirs, edited, 1) === `${edited + 1}/1`; edited += 1);
      return theirs.actions.setCells('s1', [[edited, 3, 'theirs'], [edited, 4, null]]);
    });
    await sort();
    expect(edited).toBeGreaterThan(1);
    expect([cell(model, edited - 1, 3), cell(model, edited - 1, 4)]).toEqual(['theirs', undefined]);
    expect([cell(model, edited, 3), cell(model, edited, 4)]).toEqual([`${edited + 1}/3`, `${edited + 1}/4`]);
  });

  test('an edit of a place that is sorted already stays there', async () => {
    const { model, sort } = await interrupted((theirs) => theirs.actions.setCells('s1', [[1, 3, 'theirs']]));
    await sort();
    expect(cell(model, 1, 3)).toBe('theirs');
    expect(cell(model, ROWS, 3)).toBe('1/3');
  });

  test('the first row, taken first, keeps a later edit of its old place where it was typed', async () => {
    // Place 1 holds the second row by then, so this is an edit of that row where it now stands.
    const { model, sort } = await interrupted((theirs) => theirs.actions.setCells('s1', [[1, 1, 'theirs']]));
    await sort();
    expect([cell(model, 1, 1), cell(model, ROWS, 1)]).toEqual(['theirs', '1/1']);
  });

  test('a style given to a row that is not yet written goes with it', async () => {
    const { model, sort } = await interrupted((theirs) => theirs.actions.setStyle('s1', { top: 100, left: 3, bottom: 100, right: 3 }, { bold: true }));
    await sort();
    expect([model.view('s1').styleAt(99, 3), model.view('s1').styleAt(100, 3)]).toEqual([{ bold: true }, undefined]);
  });

  test('undo takes their edit back to the row it was made on', async () => {
    const { model, sort } = await interrupted((theirs) => theirs.actions.setCells('s1', [[100, 3, 'theirs']]));
    await sort();
    await done(model.undo());
    expect(cell(model, 100, 3)).toBe('theirs');
    expect([rowOf(model, 99), rowOf(model, 101)]).toEqual([named(99), named(101)]);
  });

  test('rows they insert inside the area stay, empty, and the order goes on around them', async () => {
    const { model, sort } = await interrupted((theirs) => theirs.actions.insertRows('s1', 100, 2));
    expect(await sort()).toEqual({ done: true });
    expect(rowsNow(model)).toEqual([...numbers(2, ROWS), '1']);
    expect([cell(model, 100, 1), cell(model, 101, 1)]).toEqual([undefined, undefined]);
    for (let row = 1; row <= ROWS; row += 1) {
      const at = row < 100 ? row : row + 2;
      expect(rowOf(model, at)).toEqual(named((row % ROWS) + 1));
    }
  });

  test('a row they delete before it is written is gone, and the others are sorted without loss', async () => {
    const { model, sort } = await interrupted((theirs) => theirs.actions.deleteRows('s1', 100, 100));
    expect(await sort()).toEqual({ done: true });
    expect(rowsNow(model)).toEqual([...numbers(2, 99), ...numbers(101, ROWS), '1']);
    for (let at = 1; at < ROWS; at += 1) expect(rowOf(model, at)).toEqual(named(Number(rowsNow(model)[at - 1])));
  });

  test('a row they delete after it is written takes what they saw in it, and nothing else', async () => {
    // Place 1 shows the second row when they delete it.
    const { model, sort } = await interrupted((theirs) => theirs.actions.deleteRows('s1', 1, 1));
    expect(await sort()).toEqual({ done: true });
    expect(rowsNow(model)).toEqual([...numbers(3, ROWS), '1']);
    expect(rowOf(model, ROWS - 1)).toEqual(named(1));
  });

  test('the last row they delete leaves what was to go there on the row before', async () => {
    const { model, sort } = await interrupted((theirs) => theirs.actions.deleteRows('s1', ROWS, ROWS));
    await sort();
    expect(rowsNow(model)).toEqual([...numbers(2, ROWS - 1), '1']);
    expect(rowOf(model, ROWS - 1)).toEqual(named(1));
  });

  /** The first place the other person finds not yet written. */
  const firstLeft = (theirs: SheetModel) => {
    let row = 1;
    while (cell(theirs, row, 1) === `${row + 1}/1`) row += 1;
    return row;
  };

  test('the next row deleted gives the place before it what follows', async () => {
    let gone = 0;
    const { model, sort } = await interrupted((theirs) => theirs.actions.deleteRows('s1', (gone = firstLeft(theirs)), gone));
    await sort();
    expect(rowsNow(model)).toEqual([...numbers(2, gone - 1), ...numbers(gone + 1, ROWS), '1']);
    expect(rowOf(model, gone - 1)).toEqual(named(gone + 1));
  });

  test('every row not yet written deleted leaves the first row on the last place written', async () => {
    let gone = 0;
    const { model, sort } = await interrupted((theirs) => theirs.actions.deleteRows('s1', (gone = firstLeft(theirs)), ROWS));
    expect(await sort()).toEqual({ done: true });
    expect(rowsNow(model)).toEqual([...numbers(2, gone - 1), '1']);
    expect(rowOf(model, gone - 1)).toEqual(named(1));
  });

  test('a column they delete takes its cells and no others', async () => {
    const { model, sort } = await interrupted((theirs) => theirs.actions.deleteCols('s1', 2, 2));
    await sort();
    for (let row = 1; row <= ROWS; row += 1) {
      const from = (row % ROWS) + 1;
      expect([cell(model, row, 1), cell(model, row, 2)]).toEqual([nameOf(from, 1), nameOf(from, 3)]);
    }
  });

  test('a sheet they delete ends the sort', async () => {
    const { model, sort } = await interrupted(async (theirs) => {
      await theirs.actions.addSheet('Other');
      await theirs.actions.deleteSheet('s1');
    });
    expect(await sort()).toEqual({ dropped: true, reason: 'sheet' });
    expect(model.raw.order).not.toContain('s1');
  });

  test('a row below that they edit is not part of the sort', async () => {
    const { model, sort } = await interrupted((theirs) => theirs.actions.setCells('s1', [[ROWS + 1, 1, 'below']]));
    await sort();
    expect(cell(model, ROWS + 1, 1)).toBe('below');
  });
});
