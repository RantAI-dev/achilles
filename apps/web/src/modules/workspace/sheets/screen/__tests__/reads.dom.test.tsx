// What a keypress or a change reads stays with what it touches, not with what the sheet holds.
import { act, render } from '@testing-library/react';
import { describe, expect, spyOn, test } from 'bun:test';
import { useSyncExternalStore } from 'react';
import * as Y from 'yjs';
import { selectRange } from '../../grid/selection';
import type { Area } from '../../grid/types';
import type { SheetModel } from '../../model/types';
import { clearContents } from '../cellCommands';
import { Controller } from '../controller';
import { StatusLine } from '../StatusLine';
import { Workbook } from '../workbook';
import { FakeCalc } from './support/fakeCalc';
import { person, room } from './support/mount';
import { StandInText } from './support/standInText';

async function editor(fill: (model: SheetModel, sheet: string) => void) {
  const { h } = room((model) => {
    model.actions.addSheet('Two');
    fill(model, model.raw.order[0]);
  });
  const me = await person(h, 'ada');
  const doc = me.session.getSnapshot().doc as Y.Doc;
  const controller = new Controller(me.session, new StandInText(), () => ({ year: 2026, month: 12, day: 23 }));
  const calc = new FakeCalc();
  const workbook = new Workbook(doc, calc, { editable: () => true });
  await act(async () => controller.attach(workbook));
  const [sheet, second] = workbook.model.raw.order;
  return { controller, calc, workbook, sheet, second };
}

/** A hundred numbers in column A. */
const column = (model: SheetModel, sheet: string) =>
  void model.actions.setCells(sheet, Array.from({ length: 100 }, (_, i) => [i + 1, 1, 1] as const));

describe('clearing the selection', () => {
  const read = async (area: Area) => {
    const { controller, workbook, sheet } = await editor(column);
    const view = controller.view();
    spyOn(controller, 'view').mockReturnValue(view);
    const asked = spyOn(view, 'cellAt');
    const walked = spyOn(workbook.model.raw.sheets.get(sheet)!.cells as Map<string, unknown>, 'keys');
    await act(async () => clearContents(controller, area));
    const reads = { asked: asked.mock.calls.length, walks: walked.mock.calls.length };
    return { reads, left: [1, 2, 100].map((row) => view.cellAt(row, 1)) };
  };

  test('asks only for the places of an area smaller than the sheet is full', async () => {
    const { reads, left } = await read({ top: 1, left: 1, bottom: 2, right: 2 });
    expect(reads).toEqual({ asked: 4, walks: 0 });
    expect(left).toEqual([undefined, undefined, 1]);
  });

  test('walks the cells when the area is larger than they are many', async () => {
    const { reads, left } = await read({ top: 1, left: 1, bottom: 1000, right: 26 });
    expect(reads).toEqual({ asked: 100, walks: 1 });
    expect(left).toEqual([undefined, undefined, undefined]);
  });
});

describe('the sums at the foot', () => {
  function Foot({ controller }: { controller: Controller }) {
    useSyncExternalStore(controller.signal.subscribe, controller.signal.version);
    return <StatusLine controller={controller} />;
  }

  async function foot(to: { row: number; col: number }) {
    const given = await editor(column);
    const view = render(<Foot controller={given.controller} />);
    await act(async () => given.controller.place(selectRange([], { row: 1, col: 1 }, to)));
    const asked = spyOn(given.calc, 'valueOf');
    const sum = () => /Sum: ([0-9,.]+)/.exec(view.container.textContent ?? '')?.[1];
    const write = (sheet: string, row: number, col: number, value: number) =>
      act(async () => void given.workbook.model.actions.setCells(sheet, [[row, col, value]]));
    return { ...given, asked, sum, write };
  }

  test('are not counted again for a change that leaves the selection alone', async () => {
    const { asked, sum, write, calc, workbook, sheet, second } = await foot({ row: 10, col: 1 });
    expect(sum()).toBe('10');
    await write(sheet, 11, 1, 5);
    await write(sheet, 1, 2, 5);
    await write(second, 1, 1, 5);
    await act(async () => calc.post(sheet, [`${workbook.model.view(sheet).rowAt(20)}:${workbook.model.view(sheet).colAt(1)}`]));
    expect(asked.mock.calls.length).toBe(0);
    expect(sum()).toBe('10');
  });

  test('are counted again when the selection or the structure of its sheet changes', async () => {
    const { sum, write, calc, workbook, sheet } = await foot({ row: 10, col: 1 });
    await write(sheet, 3, 1, 5);
    expect(sum()).toBe('14');

    const view = workbook.model.view(sheet);
    const key = `${view.rowAt(4)}:${view.colAt(1)}`;
    calc.values.set(`${sheet}/${key}`, { value: 100, text: '100' });
    await act(async () => calc.post(sheet, [key]));
    expect(sum()).toBe('113');

    // The second of the two is under the merge now and is not counted.
    await act(async () => void workbook.model.actions.merge(sheet, { top: 1, left: 1, bottom: 2, right: 1 }));
    expect(sum()).toBe('112');
  });

  test('of a large selection are counted after the frame of the change', async () => {
    const { asked, sum, write, sheet } = await foot({ row: 1000, col: 26 });
    expect(sum()).toBe('100');
    await write(sheet, 500, 3, 5);
    await write(sheet, 501, 3, 5);
    expect(asked.mock.calls.length).toBe(0);
    expect(sum()).toBe('100');

    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 300)));
    expect(sum()).toBe('110');
    // Two changes, one count.
    expect(asked.mock.calls.length).toBeLessThanOrEqual(102);
  });
});
