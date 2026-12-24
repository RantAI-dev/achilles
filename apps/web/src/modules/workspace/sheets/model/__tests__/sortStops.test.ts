// A sort that stops between two of its transactions: the page closes, the right goes, the document
// is loaded again. What is there then holds every row once.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { shiftFormula } from '../shiftTokens';
import type { Area, SheetModel, StoredCell } from '../types';
import { done, measure, open, other, seededDoc } from './helpers';
import { randomOf, type Random } from './randomWriter';

type Input = [row: number, col: number, value: string | number];

const area = (top: number, left: number, bottom: number, right: number): Area => ({ top, left, bottom, right });
const numbers = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

function shuffled(random: Random, length: number): number[] {
  const order = Array.from({ length }, (_, i) => i);
  for (let i = length - 1; i > 0; i -= 1) {
    const j = random(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

/** A formula with every reference that moves along as the distance from its own row. */
function relative(model: SheetModel, value: StoredCell | undefined, row: number): unknown {
  if (typeof value !== 'string' || !value.startsWith('=')) return value ?? null;
  return value.replace(/([`:])([^`:,$]+),/g, (_, mark: string, id: string) => `${mark}${(model.view('s1').rowOf(id) ?? 0) - row},`);
}

/** The plain style, which keeps a line's style from showing through, looks like none. */
const shown = (style: object | undefined) => (style && Object.keys(style).length > 0 ? style : null);

/** What a row holds, so that it reads the same wherever it stands. */
const rowText = (model: SheetModel, row: number, cols: number) =>
  JSON.stringify(numbers(1, cols).map((col) => [relative(model, model.view('s1').cellAt(row, col), row), shown(model.view('s1').styleAt(row, col))]));

const rowTexts = (model: SheetModel, top: number, bottom: number, cols: number) => numbers(top, bottom).map((row) => rowText(model, row, cols));

/** How many of `found` are not among `wanted`, each wanted one taken once. */
function strangers(found: readonly string[], wanted: readonly string[]): number {
  const left = new Map<string, number>();
  for (const text of wanted) left.set(text, (left.get(text) ?? 0) + 1);
  return found.filter((text) => {
    const count = left.get(text) ?? 0;
    left.set(text, count - 1);
    return count <= 0;
  }).length;
}

const loaded = (doc: Y.Doc) => {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return open({}, copy).model;
};

/** Every update `doc` makes while `act` runs, told to a copy one at a time. */
async function stops(doc: Y.Doc, act: () => unknown, check: (copy: Y.Doc) => void): Promise<number> {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  const updates: Uint8Array[] = [];
  const keep = (update: Uint8Array) => void updates.push(update);
  doc.on('update', keep);
  await act();
  doc.off('update', keep);
  for (const update of updates) {
    Y.applyUpdate(copy, update);
    check(copy);
  }
  return updates.length;
}

const TOP = 5;

/** A sheet of random rows from row 5 on: contents, formulas, styles, gaps, sometimes long or wide. */
async function randomSheet(seed: number) {
  const random = randomOf(seed);
  const wide = seed % 6 === 0;
  const long = seed % 3 === 1;
  const rows = wide ? 6 + random(10) : 8 + random(50);
  const cols = wide ? 45 + random(50) : 2 + random(9);
  const { model, doc } = open({}, seededDoc());
  if (cols > 26) await done(model.actions.insertCols('s1', 27, cols - 26));
  const cells: Input[] = [];
  for (const row of numbers(TOP, TOP + rows - 1)) {
    for (const col of numbers(1, cols)) {
      const unique = row * 1000 + col;
      const kind = random(8);
      if (kind === 0) continue;
      if (long && col === 2) cells.push([row, col, `${unique}${'é'.repeat(4_000 + random(5_000))}`]);
      else if (kind === 1) cells.push([row, col, `=\`r${row},c1\`+${unique}`]);
      else if (kind === 2) cells.push([row, col, `=\`$r1,$c1\`+${unique}`]);
      // No sort takes these past an edge of the sheet.
      else if (kind === 3) cells.push([row, col, `=\`r${row - 1},c1\`+SUM(\`r${row},c1:r${row + 2},c1\`)+${unique}`]);
      else if (kind < 6) cells.push([row, col, unique]);
      else cells.push([row, col, `t${unique}`]);
    }
  }
  await done(model.actions.setCells('s1', cells));
  for (const row of numbers(TOP, TOP + rows - 1)) {
    if (random(4) === 0) await done(model.actions.setStyle('s1', area(row, 1 + random(cols), row, cols), { bold: true }));
    if (random(6) === 0) await done(model.actions.setStyle('s1', area(row, 1, row, cols), { italic: true }));
  }
  return { model, doc, rows, cols, wide, order: shuffled(random, rows) };
}

describe('a sort that stops after any of its transactions', () => {
  test.each(numbers(1, 36))('holds every row once, sheet %i', async (seed) => {
    const { model, doc, rows, cols, wide, order } = await randomSheet(seed);
    const bottom = TOP + rows - 1;
    const before = rowTexts(model, TOP, bottom, cols);
    const sorted = order.map((from) => before[from]);
    // A row too wide for one transaction: the two being exchanged may be cut through.
    const cut = wide ? 2 : 0;
    const whole = (copy: Y.Doc) => expect(strangers(rowTexts(loaded(copy), TOP, bottom, cols), before)).toBeLessThanOrEqual(cut);

    await stops(doc, () => done(model.actions.sortRows('s1', area(TOP, 1, bottom, cols), order)), whole);
    expect(rowTexts(model, TOP, bottom, cols)).toEqual(sorted);
    await stops(doc, () => done(model.undo()), whole);
    expect(rowTexts(model, TOP, bottom, cols)).toEqual(before);
    await stops(doc, () => done(model.redo()), whole);
    expect(rowTexts(model, TOP, bottom, cols)).toEqual(sorted);
  }, 30_000);

  test('a wide row in many transactions is the only pair cut through', async () => {
    const { model, doc } = open({}, seededDoc());
    const [rows, cols] = [30, 130];
    await done(model.actions.insertCols('s1', 27, cols - 26));
    await done(model.actions.setCells('s1', numbers(1, rows).flatMap((row) => numbers(1, cols).map((col): Input => [row, col, `${row}/${col}`]))));
    const before = rowTexts(model, 1, rows, cols);
    let most = 0;
    const transactions = await stops(
      doc,
      () => done(model.actions.sortRows('s1', area(1, 1, rows, cols), shuffled(randomOf(3), rows))),
      (copy) => (most = Math.max(most, strangers(rowTexts(loaded(copy), 1, rows, cols), before))),
    );
    expect(transactions).toBeGreaterThan(rows);
    expect(most).toBe(2);
  }, 30_000);
});

const ROWS = 200;
const COLS = 26;

/** The rows the cells of each row came from, told by the names before `/` or `#`. */
function mixed(model: SheetModel): number[] {
  const view = model.view('s1');
  return numbers(1, view.rowCount).filter((row) => {
    const from = new Set<string>();
    for (const col of numbers(1, COLS)) {
      const value = view.cellAt(row, col);
      if (value !== undefined) from.add(String(value).split(/[/#]/)[0]);
    }
    return from.size > 1;
  });
}

const values = (model: SheetModel) => {
  const view = model.view('s1');
  return numbers(1, view.rowCount)
    .flatMap((row) => numbers(1, COLS).map((col) => view.cellAt(row, col)))
    .filter((value) => value !== undefined)
    .map(String)
    .sort();
};

describe('another person works between the transactions of a sort', () => {
  test.each([1, 2, 3, 4, 5, 6])('nothing is lost or there twice, round %i', async (seed) => {
    const random = randomOf(seed);
    const doc = seededDoc();
    /** Every value that has to be there, once. */
    const wanted = new Set<string>();
    let sorting = false;
    let typed = 0;
    let acted = 0;
    const { model } = open(
      {
        pause: async () => {
          if (!sorting) return;
          await other(doc, async (theirs) => {
            for (let i = random(4); i > 0; i -= 1) {
              const view = theirs.view('s1');
              const row = 1 + random(ROWS - 10);
              const col = 1 + random(COLS);
              const found = view.cellAt(row, col);
              const action = random(6);
              acted += 1;
              if (action === 0) {
                for (const at of numbers(1, COLS)) wanted.delete(String(view.cellAt(row, at)));
                await theirs.actions.deleteRows('s1', row, row);
              } else if (action === 1) {
                await theirs.actions.insertRows('s1', row, 1);
              } else {
                const beside = numbers(1, COLS).map((at) => view.cellAt(row, at)).find((value) => value !== undefined);
                const name = `${beside === undefined ? `new${typed}` : String(beside).split(/[/#]/)[0]}#${(typed += 1)}`;
                if (found !== undefined) wanted.delete(String(found));
                if (action !== 2) wanted.add(name);
                await theirs.actions.setCells('s1', [[row, col, action === 2 ? null : name]]);
              }
            }
          });
        },
      },
      doc,
    );
    const cells = numbers(1, ROWS).flatMap((row) => numbers(1, COLS).map((col): Input => [row, col, `${row}/${col}`]));
    for (const [, , value] of cells) wanted.add(String(value));
    await done(model.actions.setCells('s1', cells));

    sorting = true;
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    const replica = open({}, copy).model;
    const updates: [Uint8Array, unknown][] = [];
    doc.on('update', (update: Uint8Array, origin: unknown) => void updates.push([update, origin]));
    // What is wanted changes while the sort runs, so each stop is looked at as it happens.
    doc.on('update', (update: Uint8Array, origin: unknown) => {
      Y.applyUpdate(copy, update);
      if (origin === 'remote') return;
      expect(mixed(replica)).toEqual([]);
      expect(values(replica)).toEqual([...wanted].sort());
    });
    await done(model.actions.sortRows('s1', area(1, 1, ROWS, COLS), shuffled(random, ROWS)));
    expect(updates.length).toBeGreaterThan(20);
    expect(acted).toBeGreaterThan(10);
    expect(mixed(model)).toEqual([]);
    expect(values(model)).toEqual([...wanted].sort());
  }, 30_000);
});

describe('long texts that another person writes while a sort runs', () => {
  test('keeps every transaction within the limits, and one pair at most cut through', async () => {
    const doc = seededDoc();
    const [rows, cols] = [200, 26];
    let sorting = false;
    let pasted = false;
    const { model } = open(
      {
        pause: async () => {
          if (!sorting || pasted) return;
          pasted = true;
          // Into two rows that are still to come, every column: far more than one transaction takes.
          await other(doc, async (theirs) => {
            for (const col of numbers(1, cols)) {
              await theirs.actions.setCells('s1', [150, 151].map((row): Input => [row, col, `${row}/${col}/${'é'.repeat(30_000)}`]));
            }
          });
        },
      },
      doc,
    );
    await done(model.actions.setCells('s1', numbers(1, rows).flatMap((row) => numbers(1, cols).map((col): Input => [row, col, `${row}/${col}`]))));
    const found = measure(doc);
    let ours = 0;
    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== 'remote' && sorting) ours = Math.max(ours, update.byteLength);
    });
    sorting = true;
    // Each row gets what the one below it had, written from the top.
    await done(model.actions.sortRows('s1', area(1, 1, rows, cols), numbers(0, rows - 1).map((i) => (i + 1) % rows)));
    expect(pasted).toBe(true);
    // Two such texts and what goes with them, and no more.
    expect(ours).toBeLessThan(200_000);
    expect(found.items).toBeLessThanOrEqual(500);
    for (const row of [150, 151]) {
      expect(numbers(1, cols).map((col) => String(model.view('s1').cellAt(row - 1, col)).split('/')[0])).toEqual(Array(cols).fill(String(row)));
    }
  }, 30_000);
});

/** Every order of the rows `from` to `from + 3`, with formulas that reach up and down from them. */
function orders(rest: number[] = [0, 1, 2, 3]): number[][] {
  if (rest.length === 0) return [[]];
  return rest.flatMap((first) => orders(rest.filter((other) => other !== first)).map((tail) => [first, ...tail]));
}

/** The references of a formula that read as an error: gone, or past the last row. */
const errors = (value: StoredCell | undefined, rows = 1000) =>
  [...String(value).matchAll(/#REF!|#(\d+),/g)].filter(([, row]) => row === undefined || Number(row) > rows).length;

describe('a formula that goes through several places', () => {
  /** What the row's formulas read as a copy from their first row to their last. */
  function expectCopies(model: SheetModel, top: number, order: readonly number[], written: readonly string[]) {
    const grids = { raw: model.raw, view: (id: string) => model.view(id) };
    const at = (row: number) => ({ sheet: 's1', row, col: 2 });
    order.forEach((from, to) => {
      expect(model.view('s1').cellAt(top + to, 2)).toBe(shiftFormula(written[from], at(top + from), at(top + to), grids));
    });
  }

  /** References to the rows above and below that are on the sheet from where the formula is written. */
  const written = (row: number, rowCount: number) =>
    `=${[-3, -1, 0, 1, 3]
      .filter((step) => row + step >= 1 && row + step <= rowCount)
      .map((step) => `\`r${row + step},c1\``)
      .join('+')}`;

  test.each([
    ['at the top of the sheet', 1],
    ['at the bottom of the sheet', 997],
  ])('ends as the copy from its first row to its last, %s', async (_where, top) => {
    for (const order of orders()) {
      const { model } = open({}, seededDoc());
      const formulas = numbers(top, top + 3).map((row) => written(row, 1000));
      await done(model.actions.setCells('s1', formulas.map((formula, i): Input => [top + i, 2, formula])));
      await done(model.actions.sortRows('s1', area(top, 1, top + 3, 2), order));
      expectCopies(model, top, order, formulas);
    }
  });

  test('keeps its references when its way goes past the top of the sheet', async () => {
    const doc = seededDoc();
    let sorting = false;
    const { model } = open(
      {
        pause: async () => {
          if (!sorting) return;
          sorting = false;
          // Row 40 shows the first row of the cycle just then, so row 30 sets out next.
          await other(doc, (theirs) => theirs.actions.deleteRows('s1', 40, 40));
        },
      },
      doc,
    );
    // Row 30 refers to row 5. It goes to 20, from where that would be above the sheet, and ends in 35.
    const cycle = [10, 40, 30, 20, 35];
    const order = numbers(0, 249).map((i) => (i < 49 ? i : i === 249 ? 49 : i + 1));
    cycle.forEach((row, i) => (order[row - 1] = cycle[(i + 1) % cycle.length] - 1));
    await done(
      model.actions.setCells('s1', [
        ...numbers(50, 250).flatMap((row) => numbers(1, 26).map((col): Input => [row, col, row])),
        // Long enough that each exchange is a transaction of its own.
        ...cycle.map((row): Input => [row, 1, `${row}${'é'.repeat(30_000)}`]),
        [30, 2, '=`r5,c1`'],
      ]),
    );
    sorting = true;
    await done(model.actions.sortRows('s1', area(1, 1, 250, 26), order));
    expect(sorting).toBe(false);
    expect(model.view('s1').cellAt(35, 2)).toBe('=`r10,c1`');
  });

  test('is shifted from its own row also when its column took no write and the exchange is cut', async () => {
    const { model } = open({}, seededDoc());
    await done(model.actions.insertCols('s1', 27, 94));
    // So long that a copy further down does not fit a cell, and it stays as it is on the way.
    const long = `=\`r999,c1\`+${'`r30,c1`+'.repeat(907)}0`;
    const held = (row: number, col: number) => (col === 1 && (row === 19 || row === 21) ? long : `${row}/${col}`);
    await done(model.actions.setCells('s1', [19, 20, 21, 100].flatMap((row) => numbers(1, 120).map((col): Input => [row, col, held(row, col)]))));
    // Row 19 gets what row 100 has, 100 what 21 has, 21 what 20 has, and 20 what 19 had.
    const from = new Map([[19, 100], [100, 21], [21, 20], [20, 19]]);
    await done(model.actions.sortRows('s1', area(19, 1, 100, 120), numbers(19, 100).map((row) => (from.get(row) ?? row) - 19)));
    const grids = { raw: model.raw, view: (id: string) => model.view(id) };
    const copy = shiftFormula(long, { sheet: 's1', row: 19, col: 1 }, { sheet: 's1', row: 20, col: 1 }, grids);
    expect(errors(copy)).toBe(0);
    expect(model.view('s1').cellAt(20, 1)).toBe(copy);
  });

  test('has no reference lost past the bottom of the sheet at any stop on the way', async () => {
    const { model, doc } = open({}, seededDoc());
    // Row 996 refers three rows down; it goes to 999, 998 and 1000 and ends in 997.
    const order = [3, 0, 4, 2, 1];
    // The others read their own row, so that no copy to a last place reads past the end.
    const formulas = numbers(996, 1000).map((row) => `=\`r${row === 996 ? 999 : row},c1\``);
    const cells = formulas.flatMap((formula, i): Input[] => [
      [996 + i, 2, formula],
      // Long enough that each exchange is a transaction of its own.
      [996 + i, 1, `${i}${'é'.repeat(30_000)}`],
    ]);
    await done(model.actions.setCells('s1', cells));
    const transactions = await stops(
      doc,
      () => done(model.actions.sortRows('s1', area(996, 1, 1000, 2), order)),
      (copy) => {
        const view = loaded(copy).view('s1');
        for (const row of numbers(996, 1000)) expect(errors(view.cellAt(row, 2))).toBe(0);
      },
    );
    // The plain style, then one for each exchange.
    expect(transactions).toBe(5);
    expectCopies(model, 996, order, formulas);
  });

  test('keeps a reference that was off the sheet before as it is, and copies the others at every stop', async () => {
    const { model, doc } = open({}, seededDoc());
    const order = [3, 0, 4, 2, 1];
    // One reference to its own row, one far past the last row and one that is gone.
    const formulas = numbers(996, 1000).map((row) => `=\`r${row},c1\`+\`#2000,c1\`+#REF!`);
    await done(
      model.actions.setCells(
        's1',
        formulas.flatMap((formula, i): Input[] => [
          [996 + i, 2, formula],
          [996 + i, 1, `${i}${'é'.repeat(30_000)}`],
        ]),
      ),
    );
    await stops(
      doc,
      () => done(model.actions.sortRows('s1', area(996, 1, 1000, 2), order)),
      (copy) => {
        const view = loaded(copy).view('s1');
        for (const row of numbers(996, 1000)) {
          expect(String(view.cellAt(row, 2))).toStartWith(`=\`r${row},c1\``);
          expect(errors(view.cellAt(row, 2))).toBe(2);
        }
      },
    );
    expectCopies(model, 996, order, formulas);
  });
});

/** Forty rows of 140 columns, so that every exchange is cut, and some with a text over the budget. */
const [HIGH, WIDE] = [40, 140];
/** The same in every row: an exchange has nothing to write there. */
const SAME = [1, 2, 120];
/** A formula that reads its own row. */
const READS = [4, 130];

function heldAt(row: number, col: number): string {
  if (SAME.includes(col)) return 'same';
  if (READS.includes(col)) return `=\`r${row},c1\`+${row * 1000 + col}`;
  return col === 3 && row % 5 === 0 ? `${row}.${col}:${'中'.repeat(30_000)}` : `${row}.${col}`;
}

/** A value wherever it stands, and the row it was in first; theirs and the same ones have none. */
const keyOf = (value: StoredCell) => (String(value).startsWith('=') ? `=${String(value).split('+')[1]}` : String(value));
function tagOf(value: StoredCell | undefined): string | null {
  if (value === undefined || value === 'same' || String(value).startsWith('their')) return null;
  const key = keyOf(value);
  return key.startsWith('=') ? String(Math.floor(Number(key.slice(1)) / 1000)) : key.split('.')[0];
}

const lineNumbers = numbers(TOP, TOP + HIGH - 1);
const cellsOf = (model: SheetModel, row: number) => numbers(1, WIDE).map((col) => model.view('s1').cellAt(row, col));
const tagsOf = (model: SheetModel, row: number) => [...new Set(cellsOf(model, row).map(tagOf).filter((tag) => tag !== null))];

/** At any stop: nothing lost or there twice, no reference lost, and the pair being exchanged at most mixed. */
function expectSound(model: SheetModel, wanted: readonly string[]) {
  const found = lineNumbers.flatMap((row) => cellsOf(model, row)).filter((value) => value !== undefined);
  const keys = found.map(keyOf);
  expect([strangers(keys, wanted), strangers(wanted, keys)]).toEqual([0, 0]);
  expect(found.filter((value) => errors(value) > 0)).toEqual([]);
  expect(lineNumbers.filter((row) => tagsOf(model, row).length > 1).length).toBeLessThanOrEqual(2);
}

describe('another person edits, deletes and formats between the parts of wide exchanges', () => {
  test.each([1, 2, 3])('keeps every row whole and every edit with it or where it was typed, round %i', async (seed) => {
    const random = randomOf(100 + seed);
    const doc = seededDoc();
    const wanted: string[] = [];
    const drop = (value: StoredCell | undefined) => {
      if (value !== undefined) wanted.splice(wanted.indexOf(keyOf(value)), 1);
    };
    /** What they typed: the row it was typed in, and the rows that one showed then. */
    const typed = new Map<string, { row: string; tags: (string | null)[] }>();
    /** By the first row of a content: the columns they made bold. */
    const bold = new Map<string, Set<number>>();
    let sorting = false;
    const did = { edited: 0, deleted: 0, formatted: 0 };

    async function act(theirs: SheetModel) {
      const view = theirs.view('s1');
      const row = TOP + random(HIGH - did.deleted);
      const col = 1 + random(WIDE);
      const found = view.cellAt(row, col);
      const tags = tagsOf(theirs, row);
      const action = random(6);
      // A row of the pair that is cut through shows two: they delete and format whole rows only.
      const whole = tags.length === 1 ? tags[0] : null;
      if (action === 0) {
        if (whole === null || did.deleted === 5) return;
        did.deleted += 1;
        cellsOf(theirs, row).forEach(drop);
        await theirs.actions.deleteRows('s1', row, row);
      } else if (action < 3) {
        if (whole === null) return;
        did.formatted += 1;
        const [left, right] = action === 1 ? [1, WIDE] : [col, col];
        bold.set(whole, new Set([...(bold.get(whole) ?? []), ...numbers(left, right)]));
        await theirs.actions.setStyle('s1', area(row, left, row, right), { bold: true });
      } else {
        did.edited += 1;
        const name = action === 3 ? null : `their${did.edited}`;
        drop(found);
        if (name !== null) {
          wanted.push(name);
          typed.set(name, { row: view.rowAt(row) as string, tags: [...tags, tagOf(found)] });
        }
        await theirs.actions.setCells('s1', [[row, col, name]]);
      }
    }

    const { model } = open(
      {
        pause: async () => {
          if (!sorting || random(3) === 0) return;
          await other(doc, async (theirs) => {
            for (let i = 1 + random(3); i > 0; i -= 1) await act(theirs);
          });
        },
      },
      doc,
    );
    await done(model.actions.insertCols('s1', 27, WIDE - 26));
    const cells = lineNumbers.flatMap((row) => numbers(1, WIDE).map((col): Input => [row, col, heldAt(row, col)]));
    await done(model.actions.setCells('s1', cells));
    wanted.push(...cells.map(([, , value]) => keyOf(String(value))));

    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    const replica = open({}, copy).model;
    doc.on('update', (update: Uint8Array, origin: unknown) => {
      Y.applyUpdate(copy, update);
      if (origin !== 'remote') expectSound(replica, wanted);
    });
    sorting = true;
    await done(model.actions.sortRows('s1', area(TOP, 1, TOP + HIGH - 1, WIDE), shuffled(random, HIGH)));

    expect(Math.min(did.edited, did.deleted, did.formatted)).toBeGreaterThan(0);
    expectSound(model, wanted);
    const view = model.view('s1');
    const tags: string[] = [];
    for (const row of lineNumbers) {
      const [tag, more] = tagsOf(model, row);
      expect(more).toBeUndefined();
      if (tag === undefined) continue;
      tags.push(tag);
      const shownBold = numbers(1, WIDE).filter((col) => (view.styleAt(row, col) as { bold?: boolean } | undefined)?.bold);
      expect(shownBold).toEqual([...(bold.get(tag) ?? [])].sort((a, b) => a - b));
      for (const value of cellsOf(model, row)) {
        const theirs = typed.get(String(value));
        if (theirs && theirs.row !== view.rowAt(row)) expect(theirs.tags).toContain(tag);
      }
    }
    expect(new Set(tags).size).toBe(tags.length);
  }, 60_000);
});
