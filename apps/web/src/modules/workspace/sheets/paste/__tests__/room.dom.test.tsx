// Where a paste finds room, what it says when there is none, and what others do while it runs.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
import * as Y from 'yjs';
import { selectCell } from '../../grid/selection';
import { createSheetModel } from '../../model/sheetModel';
import type { SheetModel } from '../../model/types';
import { Controller } from '../../screen/controller';
import { Workbook } from '../../screen/workbook';
import { FakeCalc } from '../../screen/__tests__/support/fakeCalc';
import { person, room, useGridSize, type Mounted } from '../../screen/__tests__/support/mount';
import { StandInText } from '../../screen/__tests__/support/standInText';
import type { ClipCell, ClipTable } from '../../clipboard/types';
import { pasteTable } from '../pasteTable';
import { callout, data, filled, notices, open, paste, select, sheetOf } from './support';

useGridSize(beforeAll, afterAll);

const counts = (view: Mounted) => sheetOf(view, (model, sheet) => [model.view(sheet).rowCount, model.view(sheet).colCount]);

function goTo(view: Mounted, place: string): void {
  fireEvent.change(view.nameBox(), { target: { value: place } });
  fireEvent.keyDown(view.nameBox(), { key: 'Enter' });
}

const BLOCK = '<table><tr><td colspan="2"><b>head</b></td></tr><tr><td>a</td><td>b</td></tr></table>';

/** Our own format without a source, to say a size without holding its cells. */
const sized = (rows: number, cols: number) =>
  data({ 'application/x-achilles-sheet+json': JSON.stringify({ version: 1, rows, cols, cells: [], merges: [] }) });

describe('room for a paste', () => {
  test('adds rows and columns at the end, and one undo takes all of it back', async () => {
    const view = await open(filled());
    const [rows, cols] = counts(view);
    const before = view.stored(rows, 1);
    goTo(view, `Z${rows}`);
    await paste(view, data({ 'text/html': BLOCK }), 180);
    expect(counts(view)).toEqual([rows + 1, cols + 1]);
    expect([view.stored(rows, cols), view.stored(rows + 1, cols + 1)]).toEqual(['head', 'b']);
    expect(sheetOf(view, (model, sheet) => model.view(sheet).merges)).toEqual([
      { top: rows, left: cols, bottom: rows, right: cols + 1 },
    ]);

    view.key('z', { ctrlKey: true });
    await view.settle(180);
    expect(counts(view)).toEqual([rows, cols]);
    expect(view.stored(rows, 1)).toBe(before as undefined);
    expect(view.stored(rows, cols)).toBeUndefined();
    expect(sheetOf(view, (model, sheet) => [model.view(sheet).merges, model.view(sheet).styleAt(rows, cols)])).toEqual([[], undefined]);
  });

  test.each([
    ['rows', 200_000, 1, 'A2', 'The paste would go past the last row a sheet can have, 200,000.'],
    ['columns', 1, 16_384, 'B1', 'The paste would go past the last column a sheet can have, 16,384.'],
    ['cells', 1_000, 300, 'A1', 'One paste cannot fill more than 250,000 cells.'],
  ])('says the limit of %s and writes nothing', async (_what, rows, cols, place, said) => {
    const view = await open(filled());
    goTo(view, place);
    const before = view.h.room.snapshot();
    await paste(view, sized(rows, cols));
    expect(callout(view)).toBe(said);
    expect(view.h.room.snapshot()).toEqual(before);
  });

  test('leaves the number of styles to the model, whose refusal is told', async () => {
    const given = filled();
    const styles = given.h.room.doc.getMap('styles');
    given.h.room.doc.transact(() => {
      for (let n = 0; n < 4_000; n += 1) styles.set(`held${n}`, { numFmt: `0.${n}` });
    });
    const view = await open(given);
    select(view, 1, 1);
    await paste(view, data({ 'text/html': '<table><tr><td><b>bold</b></td></tr></table>' }));
    expect(view.stored(1, 1)).toBe('bold');
    expect(notices(view)).toEqual(['Only a part was done: this workbook cannot hold more different styles.']);
  });
});

/** Enough cells for the model to write them in parts, with the page drawing between. */
const MANY = { rows: 300, cols: 20 };

function large(): ClipTable {
  const cells = new Map<string, ClipCell>();
  for (let row = 1; row <= MANY.rows; row += 1) {
    for (let col = 1; col <= MANY.cols; col += 1) cells.set(`${row}:${col}`, { text: `${row}.${col}`, value: `${row}.${col}`, style: { bold: true } });
  }
  return { ...MANY, cells, merges: [] };
}

/** An editor without a screen, whose large actions wait until they are released. */
async function editor() {
  const { h } = room();
  const me = await person(h, 'ada');
  const doc = me.session.getSnapshot().doc as Y.Doc;
  const controller = new Controller(me.session, new StandInText(), () => ({ year: 2026, month: 12, day: 23 }));
  const waiting: (() => void)[] = [];
  const workbook = new Workbook(doc, new FakeCalc(), {
    editable: () => controller.mayWrite(doc),
    pause: () => new Promise<void>((resolve) => waiting.push(resolve)),
  });
  controller.attach(workbook);
  const sheet = controller.sheetId;
  /** Another person, whose writes this editor sees as theirs. */
  const grace: SheetModel = createSheetModel(doc, { editable: () => true });
  const start = async (row: number) => {
    controller.place(selectCell([], { row, col: 1 }));
    await act(async () => pasteTable(controller, { table: large(), origin: 'web', values: false, stands: null }));
  };
  const release = () =>
    act(async () => {
      for (let n = 0; n < 500; n += 1) {
        waiting.shift()?.();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        if (!controller.progress) return;
      }
    });
  return { h, controller, workbook, sheet, grace, start, release, waiting };
}

describe('a large paste', () => {
  test('writes to the rows it was meant for while another inserts and deletes', async () => {
    const { controller, workbook, sheet, grace, start, release, waiting } = await editor();
    await start(101);
    expect(waiting.length).toBe(1);
    await act(async () => void grace.actions.insertRows(sheet, 1, 2));
    // The row that was 350 when the paste started, the 250th of the paste.
    await act(async () => void grace.actions.deleteRows(sheet, 352, 352));
    await release();

    const view = workbook.model.view(sheet);
    const at = (row: number) => [view.cellAt(row, 1), view.styleAt(row, 1)?.bold];
    expect(at(103)).toEqual(['1.1', true]);
    expect(at(351)).toEqual(['249.1', true]);
    expect(at(352)).toEqual(['251.1', true]);
    expect(at(401)).toEqual(['300.1', true]);
    expect(at(402)).toEqual([undefined, undefined]);
    expect(controller.notices).toEqual([]);
    expect(controller.selection().area).toEqual({ top: 103, left: 1, bottom: 401, right: 20 });
  });

  test('that stops half-way says so', async () => {
    const { h, controller, start, release, waiting } = await editor();
    await start(101);
    expect(waiting.length).toBe(1);
    await act(() => void h.room.setRole('ada', 'viewer'));
    await act(() => h.settle());
    await release();
    expect(controller.notices.map((notice) => notice.text)).toEqual(['Only a part was done: you can no longer edit.']);
  });
});
