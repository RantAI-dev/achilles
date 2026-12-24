// Sizing several rows or columns to their content at once.
import { act } from '@testing-library/react';
import { describe, expect, it } from 'bun:test';
import * as Y from 'yjs';
import type { SheetGridHandle } from '../../grid/types';
import { Controller } from '../controller';
import { fitLines } from '../fitLines';
import { STILL_WRITING } from '../refusalText';
import { Workbook } from '../workbook';
import { FakeCalc } from './support/fakeCalc';
import { person, room } from './support/mount';
import { StandInText } from './support/standInText';

const LONG = 'a long line of text that needs more room than a column has';

/** Twenty rows and ten columns are in view. */
const grid: SheetGridHandle = {
  focus: () => {},
  reveal: () => {},
  keepTopRow: () => {},
  rectOf: (area) => (area.top <= 20 && area.left <= 10 ? new DOMRect(0, 0, 100, 21) : null),
};

async function editor() {
  const { h } = room((model) => {
    const sheet = model.raw.order[0];
    model.actions.setCells(sheet, [[2, 1, LONG], [2, 2, LONG], [3, 1, 'one\ntwo\nthree']]);
    model.actions.resizeRows(sheet, 10, 10, 80);
  });
  const me = await person(h, 'ada');
  const doc = me.session.getSnapshot().doc as Y.Doc;
  const controller = new Controller(me.session, new StandInText(), () => ({ year: 2026, month: 12, day: 23 }));
  const workbook = new Workbook(doc, new FakeCalc(), { editable: () => true });
  controller.attach(workbook);
  controller.grid = grid;
  const view = () => workbook.model.view(controller.sheetId);
  const fit = (axis: 'row' | 'col', from: number, to: number) =>
    act(async () => fitLines(controller, document.body, axis, from, to));
  return { controller, workbook, view, fit };
}

describe('fitting several lines', () => {
  it('is one step to undo', async () => {
    const { controller, view, fit } = await editor();
    await fit('col', 1, 2);
    expect([view().colSize(1)! > 200, view().colSize(2)! > 200]).toEqual([true, true]);

    await act(async () => controller.undo());
    expect([view().colSize(1), view().colSize(2)]).toEqual([undefined, undefined]);
  });

  it('measures only the lines of the used area, and gives the others their height back', async () => {
    const { controller, workbook, view, fit } = await editor();
    const source = workbook.source(controller.sheetId);
    const read = source.cell.bind(source);
    const measured = new Set<number>();
    source.cell = (row, col) => {
      measured.add(row);
      return read(row, col);
    };
    await fit('row', 1, view().rowCount);

    expect([...measured].sort((a, b) => a - b)).toEqual([2, 3]);
    expect(view().rowSize(3)! > 40).toBe(true);
    expect(view().rowSize(10)).toBeUndefined();
  });

  it('fits the lines there are when more are asked for', async () => {
    const { controller, view, fit } = await editor();
    const { rowCount } = view();
    await fit('row', 0, rowCount + 5);

    expect(view().rowSize(3)! > 40).toBe(true);
    expect(view().rowSize(10)).toBeUndefined();
    expect([controller.callout, controller.notices]).toEqual([null, []]);
  });

  it('writes nothing while a split action runs', async () => {
    const { controller, view, fit } = await editor();
    controller.progress = { done: 0, total: 1 };
    await fit('col', 1, 2);

    expect([view().colSize(1), view().colSize(2)]).toEqual([undefined, undefined]);
    expect(controller.callout?.text).toBe(STILL_WRITING);
  });
});
