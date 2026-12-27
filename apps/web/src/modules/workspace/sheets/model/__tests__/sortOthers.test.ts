// What another person does while a large sort is being written, between two of its updates.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import type { Area, SheetModel, StoredCell } from '../types';
import { MAX_STYLES } from '../limits';
import { done, open, other, seededDoc } from './helpers';

const ROWS = 200;
const COLS = 26;
const all: Area = { top: 1, left: 1, bottom: ROWS, right: COLS };
/** Each row gets what the one below it had, the last what the first had: written from the top. */
const order = Array.from({ length: ROWS }, (_, i) => (i + 1) % ROWS);
const nameOf = (row: number, col: number) => `${row}/${col}`;

/** A sheet of texts that name their first place, sorted with `act` done at the first pause. */
async function interrupted(act: (model: SheetModel) => unknown, empty?: number) {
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
      }).filter(([, col]) => col !== empty),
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

  /** The first place the other person finds not yet written: the first row is there, on its way down. */
  const onItsWay = (theirs: SheetModel) => {
    let row = 1;
    while (cell(theirs, row, 1) === `${row + 1}/1`) row += 1;
    return row;
  };

  test('an edit of the place that shows the first row on its way goes with that row', async () => {
    let edited = 0;
    const { model, sort } = await interrupted((theirs) => theirs.actions.setCells('s1', [[(edited = onItsWay(theirs)), 3, 'theirs'], [edited, 4, null]]));
    await sort();
    expect(edited).toBeGreaterThan(1);
    expect([cell(model, ROWS, 3), cell(model, ROWS, 4)]).toEqual(['theirs', undefined]);
    expect(rowOf(model, edited)).toEqual(named(edited + 1));
    expect(rowOf(model, edited - 1)).toEqual(named(edited));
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

  // Undo puts back what the sort deleted, their entry at the place where they typed it among it.
  test('undo after an edit of the row on its way leaves their text where it was typed, and redo sorts again', async () => {
    let edited = 0;
    const { model, sort } = await interrupted((theirs) => theirs.actions.setCells('s1', [[(edited = onItsWay(theirs)), 3, 'theirs']]));
    await sort();
    await done(model.undo());
    expect([cell(model, 1, 3), cell(model, edited, 3), cell(model, ROWS, 3)]).toEqual(['1/3', 'theirs', `${ROWS}/3`]);
    await done(model.redo());
    expect([cell(model, ROWS, 3), cell(model, edited, 3), cell(model, edited - 1, 3)]).toEqual(['theirs', `${edited + 1}/3`, `${edited}/3`]);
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

  test('the place that shows the first row, deleted, takes that row along', async () => {
    let gone = 0;
    const { model, sort } = await interrupted((theirs) => theirs.actions.deleteRows('s1', (gone = onItsWay(theirs)), gone));
    await sort();
    // The row that was to go there has the one place left, the last.
    expect(rowsNow(model)).toEqual([...numbers(2, gone), ...numbers(gone + 2, ROWS), String(gone + 1)]);
    expect(rowOf(model, ROWS - 1)).toEqual(named(gone + 1));
  });

  test('every row from that place on deleted leaves the rows already written', async () => {
    let gone = 0;
    const { model, sort } = await interrupted((theirs) => theirs.actions.deleteRows('s1', (gone = onItsWay(theirs)), ROWS));
    expect(await sort()).toEqual({ done: true });
    expect(rowsNow(model)).toEqual(numbers(2, gone));
  });

  test('a text they write into a column that held nothing goes with its row', async () => {
    const { model, sort } = await interrupted((theirs) => theirs.actions.setCells('s1', [[100, 3, 'theirs']]), 3);
    await sort();
    expect([cell(model, 99, 3), cell(model, 100, 3)]).toEqual(['theirs', undefined]);
  });

  test('a style they give in a column that held nothing goes with its row', async () => {
    const { model, sort } = await interrupted((theirs) => theirs.actions.setStyle('s1', { top: 100, left: 3, bottom: 100, right: 3 }, { bold: true }), 3);
    await sort();
    expect([model.view('s1').styleAt(99, 3), model.view('s1').styleAt(100, 3)]).toEqual([{ bold: true }, undefined]);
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

type Input = [row: number, col: number, value: string];

/** An order of `rows` rows: in each run a row gets what the next one has, the last what the first had. */
const shifted = (rows: number, ...runs: [first: number, last: number][]) =>
  Array.from({ length: rows }, (_, i) => {
    const run = runs.find(([first, last]) => i + 1 >= first && i + 1 <= last);
    return !run ? i : i + 1 === run[1] ? run[0] - 1 : i + 1;
  });

/** A large sort of `cells`, where `atPause` sees each pause of it. */
async function paced(cells: Input[], cols: number, order: number[], atPause: (model: SheetModel, doc: Y.Doc) => unknown) {
  const doc = seededDoc();
  let sorting = false;
  let allowed = true;
  const { model } = open({ editable: () => allowed, pause: async () => void (sorting && (await atPause(model, doc))) }, doc);
  if (cols > COLS) await done(model.actions.insertCols('s1', COLS + 1, cols - COLS));
  await done(model.actions.setCells('s1', cells));
  const sort = async () => {
    sorting = true;
    return model.actions.sortRows('s1', { top: 1, left: 1, bottom: order.length, right: cols }, order);
  };
  return { model, sort, refuse: () => void (allowed = false) };
}

const filled = (from: number, to: number, cols: number, value = nameOf): Input[] =>
  Array.from({ length: (to - from + 1) * cols }, (_, i): Input => {
    const [row, col] = [from + Math.floor(i / cols), (i % cols) + 1];
    return [row, col, value(row, col)];
  });

describe('an exchange too wide for one transaction', () => {
  test('does not look again at a column it is done with, also one it had nothing to write in', async () => {
    let seen: (StoredCell | undefined)[] = [];
    let fired = false;
    const cells = filled(1, 40, 120, (row, col) => (col === 1 && row <= 2 ? 'same' : nameOf(row, col)));
    const { model, sort } = await paced(cells, 120, shifted(40, [1, 3], [4, 40]), async (now, doc) => {
      if (fired) return;
      fired = true;
      seen = [cell(now, 1, 2), cell(now, 1, 119)];
      await other(doc, (theirs) => theirs.actions.setCells('s1', [[1, 1, 'theirs']]));
    });
    expect(await sort()).toEqual({ done: true });
    // The pause came between two parts of the first exchange.
    expect(seen).toEqual(['2/2', '1/119']);
    expect([cell(model, 1, 1), cell(model, 2, 1), cell(model, 3, 1)]).toEqual(['theirs', '3/1', 'same']);
  }, 30_000);
});

/** Three of these letters are a long text, so that two of them are too much for one transaction. */
const long = (name: string) => `${name}${'中'.repeat(30_000)}`;

describe('after a pair that is too much for one transaction', () => {
  /** Rows 1 to 3 change places, two long texts in the first pair; the rows below are a large sort. */
  async function early(act: (theirs: SheetModel) => unknown) {
    let fired = false;
    const cells: Input[] = [[1, 1, long('A')], [2, 1, long('B')], [3, 1, 'C'], ...filled(4, 200, COLS)];
    const run = await paced(cells, COLS, shifted(200, [1, 3], [4, 200]), async (_model, doc) => {
      if (fired) return;
      fired = true;
      await other(doc, act);
    });
    expect(await run.sort()).toEqual({ done: true });
    return run.model;
  }
  const first = (model: SheetModel, col: number) => [1, 2, 3].map((row) => cell(model, row, col)?.toString()[0]);

  test('a row they delete at the pause has taken what they saw in it', async () => {
    const model = await early((theirs) => theirs.actions.deleteRows('s1', 2, 2));
    expect(first(model, 1).slice(0, 2)).toEqual(['B', 'C']);
  }, 30_000);

  test('an edit at the pause of a place that is done stays there', async () => {
    const model = await early((theirs) => theirs.actions.setCells('s1', [[1, 2, 'theirs']]));
    expect([cell(model, 1, 2), cell(model, 2, 2), cell(model, 3, 2)]).toEqual(['theirs', undefined, undefined]);
    expect(first(model, 1)).toEqual(['B', 'C', 'A']);
  }, 30_000);

  test('a sort that has written its last pair is done, whatever happens to the right then', async () => {
    const cells: Input[] = [...filled(1, 197, COLS), [198, 1, long('A')], [199, 1, 'B'], [200, 1, long('C')]];
    const run = await paced(cells, COLS, shifted(200, [1, 197], [198, 200]), (model) => {
      if (String(cell(model, 200, 1)).startsWith('A')) run.refuse();
    });
    expect(await run.sort()).toEqual({ done: true });
    expect([198, 199, 200].map((row) => String(cell(run.model, row, 1))[0])).toEqual(['B', 'C', 'A']);
  }, 30_000);
});

describe('the plain style', () => {
  test('keeps a row format given during the sort off the rows that follow into that place', async () => {
    const { model, sort } = await interrupted((theirs) => theirs.actions.setStyle('s1', { top: 150, left: 1, bottom: 150, right: COLS }, { bold: true }));
    await sort();
    const bold = Array.from({ length: ROWS }, (_, i) => i + 1).filter((row) => (model.view('s1').styleAt(row, 1) as { bold?: boolean } | undefined)?.bold);
    expect(bold).toEqual([149]);
  });

  /** A workbook that takes no other style. */
  const full = (doc: Y.Doc) => {
    const table = doc.getMap('styles');
    doc.transact(() => {
      for (let i = table.size; i < MAX_STYLES; i += 1) table.set(`x${i}`, { italic: true });
    });
  };

  test('is done without where the table is full and no line has a style', async () => {
    const doc = seededDoc();
    const { model } = open({}, doc);
    await done(model.actions.setCells('s1', [[1, 1, 'a'], [2, 1, 'b']]));
    full(doc);
    expect(await model.actions.sortRows('s1', { top: 1, left: 1, bottom: 2, right: 1 }, [1, 0])).toEqual({ done: true });
    expect(doc.getMap('styles').size).toBe(MAX_STYLES);
  });
});

describe('a formula whose home row another deletes on its way', () => {
  test('is there once, as it was written', async () => {
    const formula = '=`r999,c1`+1';
    let fired = false;
    // Rows 996 to 1000 are a cycle of their own; row 996 is the first, so its formula travels.
    const cells: Input[] = [
      ...filled(1, 995, 5),
      ...[996, 997, 998, 999, 1000].flatMap((row): Input[] => [
        [row, 1, `${row}/${'é'.repeat(30_000)}`],
        [row, 2, row === 996 ? formula : `=\`r${row},c1\``],
      ]),
    ];
    const order = shifted(1000, [1, 995]);
    [3, 0, 4, 2, 1].forEach((from, to) => (order[995 + to] = 995 + from));
    const { model, sort } = await paced(cells, 5, order, async (now, doc) => {
      if (fired || cell(now, 999, 2) !== formula) return;
      fired = true;
      await other(doc, (theirs) => theirs.actions.deleteRows('s1', 996, 996));
    });
    expect(await sort()).toEqual({ done: true });
    expect(fired).toBe(true);
    const column = (col: number) => Array.from({ length: 999 }, (_, i) => String(cell(model, i + 1, col) ?? ''));
    expect(column(2).filter((value) => value.includes('+1'))).toEqual([formula]);
    // What the deleted row showed then is gone; every other row is there once.
    const rows = column(1).map((value) => Number(value.split('/')[0])).filter((row) => row > 995);
    expect(rows.sort((a, b) => a - b)).toEqual([996, 997, 998, 1000]);
  }, 30_000);
});
