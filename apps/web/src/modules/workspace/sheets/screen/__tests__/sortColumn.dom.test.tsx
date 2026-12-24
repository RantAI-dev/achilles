// Sorting the whole sheet by a column, from the menu of its header.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { act, waitFor } from '@testing-library/react';
import type { SheetModel } from '../../model/types';
import { at, mount, room, useGridSize, type Room } from './support/mount';
import { openMenu, other, surface } from './support/others';
import { choose, colHeader, column, entries, fromMenu, onPhone, said, slowCalc } from './support/sortScreen';

useGridSize(beforeAll, afterAll);

const A_TO_Z = 'Sort sheet A to Z';
const Z_TO_A = 'Sort sheet Z to A';

/** A frozen header, then names with their numbers. */
const people = (more?: (model: SheetModel, sheet: string) => void) =>
  room((model) => {
    const sheet = model.raw.order[0];
    model.actions.setCells(sheet, [
      [1, 1, 'Name'],
      [1, 2, 'Count'],
      [2, 1, 'Sari'],
      [2, 2, 3],
      [3, 1, 'budi'],
      [3, 2, 10],
      [5, 1, 'Ana'],
      [5, 2, 1],
    ]);
    model.actions.freeze(sheet, 1, 0);
    more?.(model, sheet);
  });

describe('the menu of a column header', () => {
  test('sorts the used rows below the frozen ones by that column, both ways', async () => {
    const view = await mount(people());
    openMenu(view, colHeader(1));
    expect(entries(view)).toContain(Z_TO_A);
    await choose(view, A_TO_Z);
    expect(column(view, 1, 1, 6)).toEqual(['Name', 'Ana', 'budi', 'Sari', '', '']);
    expect(column(view, 2, 1, 6)).toEqual(['Count', 1, 10, 3, '', '']);
    // The column stays selected, and the keys go to the grid.
    await waitFor(() => expect(document.activeElement).toBe(view.input()));
    expect(view.nameBox().value).toBe('A1:A1000');

    await fromMenu(view, colHeader(2), Z_TO_A);
    expect(column(view, 2, 1, 6)).toEqual(['Count', 10, 3, 1, '', '']);
    expect(column(view, 1, 1, 6)).toEqual(['Name', 'budi', 'Sari', 'Ana', '', '']);
  });

  test('goes by the calculated value and not by what is written', async () => {
    const view = await mount(
      room((model) => {
        const sheet = model.raw.order[0];
        model.actions.setCells(sheet, [
          [1, 1, 5],
          [2, 1, '=`r1,c2`'],
          [3, 1, 1],
          [1, 2, 9],
        ]);
      }),
    );
    await fromMenu(view, colHeader(1), A_TO_Z);
    // The formula reads 9 and goes last; it pointed one row up, and does so from its new row.
    expect(column(view, 1, 1, 3)).toEqual([1, 5, '=`r2,c2`']);
    expect(column(view, 2, 1, 3)).toEqual(['', 9, '']);
  });

  test('leaves a hidden row where it is', async () => {
    const view = await mount(people((model, sheet) => model.actions.hideRows(sheet, 3, 3)));
    await fromMenu(view, colHeader(2), Z_TO_A);
    expect(column(view, 1, 1, 6)).toEqual(['Name', 'Sari', 'budi', 'Ana', '', '']);
    expect(column(view, 2, 1, 6)).toEqual(['Count', 3, 10, 1, '', '']);
  });

  test('is one step to undo', async () => {
    const view = await mount(people());
    await fromMenu(view, colHeader(1), A_TO_Z);
    view.key('z', { ctrlKey: true });
    await view.settle(180);
    expect(column(view, 1, 1, 5)).toEqual(['Name', 'Sari', 'budi', '', 'Ana']);
  });

  test('says at the cell that merged cells are to be unmerged first', async () => {
    const view = await mount(people((model, sheet) => void model.actions.merge(sheet, { top: 2, left: 3, bottom: 2, right: 4 })));
    await fromMenu(view, colHeader(1), A_TO_Z);
    expect(said(view)).toBe('Unmerge the cells first.');
    expect(column(view, 1, 2, 3)).toEqual(['Sari', 'budi']);
  });

  test('a reader is not offered it', async () => {
    const view = await mount(people());
    await act(() => void view.h.room.setRole('ada', 'viewer'));
    await view.settle();
    openMenu(view, colHeader(1));
    expect(view.queryByRole('menu') === null).toBe(true);
    expect(entries(view)).toEqual([]);
  });

  test('a phone is not offered it', async () => {
    await onPhone(async () => {
      const view = await mount(people());
      openMenu(view, colHeader(1));
      expect(view.queryByRole('menu') === null).toBe(true);
      expect(surface(view)).toBeDefined();
      expect(entries(view)).toEqual([]);
    });
  });

  test('the menu of the cells does not offer it', async () => {
    const view = await mount(people());
    openMenu(view, at(2, 1));
    await view.findByRole('menu');
    expect(entries(view)).not.toContain(A_TO_Z);
  });
});

/** A1 to A3, the middle one a formula that reads B2. */
function computed(): { given: Room; calc: ReturnType<typeof slowCalc> } {
  const calc = slowCalc();
  const made = room((model) => {
    model.actions.setCells(model.raw.order[0], [
      [1, 1, 5],
      [2, 1, '=`r2,c2`'],
      [3, 1, 7],
      [2, 2, 9],
    ]);
  });
  return { given: { ...made, calc }, calc };
}

describe('a sort by formulas', () => {
  test('waits for their values, and says so when that takes longer than a moment', async () => {
    const { given, calc } = computed();
    const view = await mount(given);
    const grace = await other(view);
    calc.wait();
    await grace((model) => void model.actions.setCells(model.raw.order[0], [[2, 2, 1]]));

    await fromMenu(view, colHeader(1), A_TO_Z);
    await waitFor(() => expect(said(view)).toBe('Sorting once the formulas are calculated'));
    expect(column(view, 1, 1, 3)).toEqual([5, '=`r2,c2`', 7]);

    await calc.answer();
    await view.settle(180);
    // By the new value of the formula, which was 9 and is 1.
    expect(column(view, 1, 1, 3)).toEqual(['=`r1,c2`', 5, 7]);
    expect(said(view)).toBe('');
  });

  test('sorts at once by a column without formulas', async () => {
    const { given, calc } = computed();
    const view = await mount(given);
    calc.wait();
    const grace = await other(view);
    await grace((model) => void model.actions.setCells(model.raw.order[0], [[1, 3, 2], [3, 3, 1]]));
    await fromMenu(view, colHeader(3), A_TO_Z);
    expect(view.stored(1, 3)).toBe(1);
  });

  test('is given up when another sheet is opened meanwhile', async () => {
    const { given, calc } = computed();
    const view = await mount(given);
    const grace = await other(view);
    calc.wait();
    await grace((model) => {
      model.actions.setCells(model.raw.order[0], [[2, 2, 1]]);
      model.actions.addSheet('Two');
    });
    await fromMenu(view, colHeader(1), A_TO_Z);
    view.key('PageDown', { ctrlKey: true });
    await view.settle();
    expect(said(view)).toBe('Nothing was sorted: another sheet was opened');
    await calc.answer();
    await view.settle(180);
    expect(column(view, 1, 1, 3)).toEqual([5, '=`r2,c2`', 7]);
  });

  test('is given up, and says so, when another deletes the sheet meanwhile', async () => {
    const { given, calc } = computed();
    const view = await mount(given);
    const grace = await other(view);
    calc.wait();
    await grace((model) => {
      model.actions.setCells(model.raw.order[0], [[2, 2, 1]]);
      model.actions.addSheet('Two');
    });
    await fromMenu(view, colHeader(1), A_TO_Z);
    await grace((model) => void model.actions.deleteSheet(model.raw.order[0]));
    expect(said(view)).toBe('That sheet is not there any more');
  });

  test('is given up when the right to edit goes, and waits no longer', async () => {
    const { given, calc } = computed();
    const view = await mount(given);
    const grace = await other(view);
    calc.wait();
    await grace((model) => void model.actions.setCells(model.raw.order[0], [[2, 2, 1]]));
    await fromMenu(view, colHeader(1), A_TO_Z);
    await waitFor(() => expect(said(view)).toBe('Sorting once the formulas are calculated'));
    await act(() => void view.h.room.setRole('ada', 'viewer'));
    await view.settle();
    expect(said(view)).toBe('');
    await calc.answer();
    await view.settle(180);
    expect(column(view, 1, 1, 3)).toEqual([5, '=`r2,c2`', 7]);
  });

  test('is given up, and says so, when a cell is being edited once they arrive', async () => {
    const { given, calc } = computed();
    const view = await mount(given);
    const grace = await other(view);
    calc.wait();
    await grace((model) => void model.actions.setCells(model.raw.order[0], [[2, 2, 1]]));
    await fromMenu(view, colHeader(1), A_TO_Z);
    view.type('half a word');
    await calc.answer();
    await view.settle(180);
    expect(column(view, 1, 2, 3)).toEqual(['=`r2,c2`', 7]);
    expect(said(view)).toBe('Nothing was sorted: a cell was being edited');
  });

  test('by another column goes on past an array formula while nothing can calculate', async () => {
    const calc = slowCalc();
    calc.broken = true;
    const given = room((model) => {
      model.actions.setCells(model.raw.order[0], [
        [1, 1, 5],
        [2, 1, 3],
        [3, 1, 7],
        // Over the third and fourth column of its row.
        [2, 3, { f: '=1', to: 'r2:c4' }],
      ]);
    });
    const view = await mount({ ...given, calc });
    await fromMenu(view, colHeader(4), A_TO_Z);
    expect(said(view)).toBe('The formulas could not be calculated, so nothing was sorted');
    expect(column(view, 1, 1, 3)).toEqual([5, 3, 7]);

    await fromMenu(view, colHeader(1), A_TO_Z);
    expect(column(view, 1, 1, 3)).toEqual([3, 5, 7]);
  });

  test('is refused by a column that an array still reaches after its last one was deleted', async () => {
    const calc = slowCalc();
    calc.broken = true;
    const given = room((model) => {
      const sheet = model.raw.order[0];
      model.actions.setCells(sheet, [
        [1, 1, 5],
        [2, 1, 3],
        [2, 2, { f: '=1', to: 'r2:c4' }],
      ]);
      model.actions.deleteCols(sheet, 4, 4);
    });
    const view = await mount({ ...given, calc });
    await fromMenu(view, colHeader(3), A_TO_Z);
    expect(said(view)).toBe('The formulas could not be calculated, so nothing was sorted');
    expect(column(view, 1, 1, 2)).toEqual([5, 3]);
  });

  test('is refused with a reason while nothing can calculate', async () => {
    const { given, calc } = computed();
    calc.broken = true;
    const view = await mount(given);
    await fromMenu(view, colHeader(1), A_TO_Z);
    expect(said(view)).toBe('The formulas could not be calculated, so nothing was sorted');
    expect(column(view, 1, 1, 3)).toEqual([5, '=`r2,c2`', 7]);

    // A column without a formula needs no calculation.
    await fromMenu(view, colHeader(2), A_TO_Z);
    expect(view.stored(1, 2)).toBe(9);
  });
});
