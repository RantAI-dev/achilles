// What a selection does where the filter hides some of its rows.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { copy, cut, data, elsewhere, header, open as openWith, paste, select } from '../../paste/__tests__/support';
import { useGridSize, type Mounted, type Room } from '../../screen/__tests__/support/mount';
import { openMenu, other, rowHeader } from '../../screen/__tests__/support/others';
import { said } from '../../screen/__tests__/support/sortScreen';
import { button, press, style } from '../../screen/__tests__/support/toolbar';
import { watchControllers } from './support/controllers';
import { AREA, filtering, people, ROWS } from './support/people';

useGridSize(beforeAll, afterAll);

let watched: ReturnType<typeof watchControllers>;
beforeEach(() => void (watched = watchControllers()));
afterEach(() => watched.restore());

const SOME_HIDDEN = 'Some rows are hidden by the filter. Clear the filter first.';

/** Rows 3 and 6, the people of Bandung, are hidden. */
const noBandung = filtering([[2, { hide: ['Bandung'] }]]);

type More = Parameters<typeof people>[0];

/** Where a row of the sheet stands on screen: a click goes by that. */
const on = (row: number) => [1, 2, 4, 5, 7, 8, 9, 10].indexOf(row) + 1;

async function open(more?: More, given?: Room): Promise<Mounted> {
  const view = await openWith(
    given ??
      people((model, sheet) => {
        more?.(model, sheet);
        noBandung(model, sheet);
      }),
  );
  await view.settle(180);
  return view;
}

/** A column from the header down to the last person, as the server holds it. */
const column = (view: Mounted, col: number, rows = 6) => Array.from({ length: rows }, (_, i) => view.stored(i + 1, col) ?? '');
const given = (col: number) => ROWS.map((row) => row[col - 1]);
const bolds = (view: Mounted, col = 1) => [1, 2, 3, 4, 5, 6].filter((row) => style(view, row, col)?.bold);

async function key(view: Mounted, name: string, init?: KeyboardEventInit) {
  view.key(name, init);
  await view.settle(180);
}

const status = (view: Mounted) => view.getByRole('group', { name: 'Status' }).textContent ?? '';
const shownFormula = (view: Mounted, row: number, col: number) => {
  select(view, on(row), col);
  return view.bar().value;
};

describe('a selection over hidden rows changes the rows in view only', () => {
  test('when it is cleared', async () => {
    const view = await open();
    select(view, on(2), 1, on(5), 2);
    await key(view, 'Delete');
    expect(column(view, 1)).toEqual(['Name', '', 'Budi', '', '', 'Eka']);
    expect(column(view, 2)).toEqual(['City', '', 'Bandung', '', '', 'Bandung']);
  });

  test('when it is made bold, also as a whole column', async () => {
    const view = await open();
    select(view, on(2), 1, on(5), 1);
    await press(view, 'Bold');
    expect(bolds(view)).toEqual([2, 4, 5]);
    header(view, 'col', 2);
    await press(view, 'Bold');
    expect(bolds(view, 2)).toEqual([1, 2, 4, 5]);
    expect(style(view, 100, 2)?.bold).toBe(true);
  });

  test('when its formats are cleared', async () => {
    const view = await open((model, sheet) => model.actions.setStyle(sheet, AREA, { bold: true }));
    select(view, on(2), 1, on(5), 1);
    await press(view, 'Clear formatting');
    expect(bolds(view)).toEqual([1, 3, 6]);
  });

  test('when it gets borders, the rim on its first and last row in view', async () => {
    const view = await open();
    select(view, on(2), 1, on(5), 1);
    await userEvent.click(button(view, 'Borders'));
    const popup = within(await view.findByRole('dialog', { name: 'Borders' }));
    await userEvent.click(popup.getByRole('button', { name: 'All borders' }));
    await view.settle(180);
    expect([2, 3, 4, 5].map((row) => style(view, row, 1)?.border !== undefined)).toEqual([true, false, true, true]);
    expect(style(view, 3, 1)).toBeUndefined();
  });

  test('when its rows are deleted, and the menu counts those', async () => {
    const view = await open();
    header(view, 'row', on(2));
    header(view, 'row', on(5), { shiftKey: true });
    openMenu(view, rowHeader(on(2)));
    await userEvent.click(await view.findByRole('menuitem', { name: 'Delete 3 rows' }));
    await view.settle(180);
    expect(column(view, 1, 4)).toEqual(['Name', 'Budi', 'Eka', '']);
    await key(view, 'z', { ctrlKey: true });
    expect(column(view, 1)).toEqual(given(1));
  });

  test('when it is summed at the foot, also after the filter changes', async () => {
    const view = await open();
    select(view, on(2), 3, on(5), 3);
    await view.settle(180);
    expect(status(view)).toContain('Sum: 32');
    expect(status(view)).toContain('Count: 3');
    const write = await other(view);
    await write((model) => void model.actions.setFilterColumn(model.raw.order[0], 2, { hide: ['Surabaya'] }));
    expect(status(view)).toContain('Sum: 24');
  });

  async function copied(): Promise<{ view: Mounted; clip: DataTransfer }> {
    const view = await openWith(people());
    await view.settle(180);
    for (const row of [2, 3, 4, 5]) {
      select(view, row, 4);
      view.type(`=C${row}*2`);
      view.key('Enter');
      await view.settle(180);
    }
    const write = await other(view);
    await write((model) => noBandung(model, model.raw.order[0]));
    select(view, on(2), 1, on(5), 4);
    return { view, clip: copy(view) };
  }

  test('when it is copied, so that formulas follow their own rows', async () => {
    const { view, clip } = await copied();
    expect(clip.getData('text/plain').split(/\r?\n/).filter(Boolean).map((line) => line.split('\t')[0])).toEqual(['Ana', 'Citra', 'Dewi']);
    select(view, on(8), 6);
    await paste(view, clip);
    expect(column(view, 6, 10).slice(7)).toEqual(['Ana', 'Citra', 'Dewi']);
    // D4 went to I9 and D5 to I10, each still beside its own person.
    expect([8, 9, 10].map((row) => shownFormula(view, row, 9))).toEqual(['=H8*2', '=H9*2', '=H10*2']);
  });

  test('also when that copy is pasted into another document', async () => {
    const { view, clip } = await copied();
    select(view, on(8), 6);
    await paste(view, elsewhere(clip));
    expect([8, 9, 10].map((row) => shownFormula(view, row, 9))).toEqual(['=H8*2', '=H9*2', '=H10*2']);
  });
});

describe('over hidden rows', () => {
  test('nothing is cut', async () => {
    const view = await open();
    select(view, on(2), 1, on(4), 3);
    const clip = data();
    cut(view, clip);
    expect([clip.getData('text/plain'), said(view)]).toEqual(['', SOME_HIDDEN]);
  });

  test('nothing is pasted into the selection', async () => {
    const view = await open();
    select(view, 1, 1);
    const clip = copy(view);
    select(view, on(2), 2, on(4), 2);
    await paste(view, clip);
    expect(said(view)).toBe(SOME_HIDDEN);
    expect(column(view, 2)).toEqual(given(2));
  });

  test('nothing is pasted that would reach into them from a cell in view', async () => {
    const view = await open();
    select(view, on(4), 1, on(5), 1);
    const clip = copy(view);
    select(view, on(2), 1);
    await paste(view, clip);
    expect(said(view)).toBe(SOME_HIDDEN);
    expect(column(view, 1)).toEqual(given(1));
  });

  test('a cut made before they were hidden is not moved', async () => {
    const view = await openWith(people());
    await view.settle(180);
    select(view, 2, 1, 4, 1);
    const clip = cut(view);
    const write = await other(view);
    await write((model) => noBandung(model, model.raw.order[0]));
    select(view, on(8), 6);
    await paste(view, clip);
    expect(said(view)).toBe(SOME_HIDDEN);
    expect([column(view, 1), view.stored(8, 6)]).toEqual([given(1), undefined]);
  });

  test('nothing is filled', async () => {
    const view = await open();
    select(view, on(2), 1, on(5), 1);
    await key(view, 'd', { ctrlKey: true });
    expect(said(view)).toBe(SOME_HIDDEN);
    expect(column(view, 1)).toEqual(given(1));
  });

  test('nothing is merged', async () => {
    const view = await open();
    select(view, on(2), 1, on(4), 2);
    await press(view, 'Merge cells');
    expect([view.queryByRole('dialog') === null, said(view)]).toEqual([true, SOME_HIDDEN]);
    expect(view.serverModel((model) => model.view(model.raw.order[0]).merges)).toEqual([]);
  });
});

describe('rows hidden by hand', () => {
  const byHand: More = (model, sheet) => model.actions.hideRows(sheet, 4, 4);

  test('count as any other row, filtered or not', async () => {
    const view = await open(byHand);
    select(view, 2, 1, 3, 1);
    await key(view, 'Delete');
    expect(column(view, 1)).toEqual(['Name', '', 'Budi', '', '', 'Eka']);
  });

  test('are cut and filled over while no filter hides a row', async () => {
    const view = await openWith(people(byHand));
    await view.settle(180);
    select(view, 2, 1, 4, 1);
    expect(cut(view).getData('text/plain')).toContain('Citra');
    await key(view, 'd', { ctrlKey: true });
    expect(column(view, 1)).toEqual(['Name', 'Ana', 'Ana', 'Ana', 'Ana', 'Eka']);
  });
});

describe('sorting with a filter', () => {
  const names = (view: Mounted) => column(view, 1);

  async function choose(view: Mounted, name: string) {
    await userEvent.click(await view.findByRole('menuitem', { name }));
    await view.settle(180);
  }

  test('"Sort sheet" starts below the header row of the filter', async () => {
    const view = await open();
    openMenu(view, { clientX: 98, clientY: 12 });
    await choose(view, 'Sort sheet A to Z');
    // With the header among them, "Name" would go below the people.
    expect(names(view)).toEqual(['Name', 'Ana', 'Budi', 'Citra', 'Dewi', 'Eka']);
  });

  test('and also when that row lies further down', async () => {
    const view = await openWith(
      people((model, sheet) => {
        model.actions.insertRows(sheet, 1, 1);
        model.actions.setCells(sheet, [[1, 1, 'Zulu']]);
        model.actions.setFilter(sheet, { ...AREA, top: 2, bottom: 7 }, false);
      }),
    );
    await view.settle(180);
    openMenu(view, { clientX: 98, clientY: 12 });
    await choose(view, 'Sort sheet A to Z');
    expect(column(view, 1, 7)).toEqual(['Zulu', 'Name', 'Ana', 'Budi', 'Citra', 'Dewi', 'Eka']);
  });

  test('"Sort range" leaves the header row when it is its first one', async () => {
    const view = await open((model, sheet) => model.actions.setCells(sheet, [[2, 1, 'Zed']]));
    select(view, 1, 1, on(5), 3);
    openMenu(view, { clientX: 98, clientY: 55 });
    await choose(view, 'Sort range');
    const dialog = view.getByRole('dialog', { name: 'Sort range' });
    expect(dialog.textContent).toContain('A2:C5');
    fireEvent.submit(dialog.querySelector('form')!);
    await view.settle(180);
    expect(names(view)).toEqual(['Name', 'Budi', 'Citra', 'Dewi', 'Zed', 'Eka']);
  });

  test('"Sort range" is not offered for the header and one row', async () => {
    const view = await open();
    select(view, 1, 1, 2, 3);
    openMenu(view, { clientX: 98, clientY: 34 });
    await view.findByRole('menuitem', { name: 'Delete 2 rows' });
    expect(view.queryByRole('menuitem', { name: 'Sort range' }) === null).toBe(true);
  });
});
