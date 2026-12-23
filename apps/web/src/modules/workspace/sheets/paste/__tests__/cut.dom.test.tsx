// Ctrl+X: nothing changes until the paste, which then moves the cells.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { fireEvent } from '@testing-library/react';
import { useGridSize, type Mounted } from '../../screen/__tests__/support/mount';
import { other } from '../../screen/__tests__/support/others';
import { callout, copy, cut, data, elsewhere, filled, notices, open, paste, select, sheetOf, type Fill } from './support';

useGridSize(beforeAll, afterAll);

const table: Fill = (model, sheet) => {
  model.actions.setCells(sheet, [[1, 1, 'one'], [2, 1, 'two'], [5, 5, 'far']]);
  model.actions.setStyle(sheet, { top: 1, left: 1, bottom: 1, right: 1 }, { bold: true });
};

const marked = (view: Mounted) => view.container.querySelector('[data-cut-outline]') !== null;
const columnA = (view: Mounted, rows = 6) => Array.from({ length: rows }, (_, i) => view.stored(i + 1, 1) ?? '');
const CHANGED = 'The cut cells had changed, so they were pasted as a copy.';

/** A1:A2 is cut. */
async function cutTwo(view: Mounted) {
  select(view, 1, 1, 2, 1);
  const clip = cut(view);
  await view.settle();
  return clip;
}

describe('cut', () => {
  test('changes nothing and marks the cells', async () => {
    const view = await open(filled(table));
    const before = view.h.room.snapshot();
    expect(marked(view)).toBe(false);
    await cutTwo(view);
    expect(view.h.room.snapshot()).toEqual(before);
    expect(marked(view)).toBe(true);
  });

  test('moves the cells at the paste, and formulas elsewhere follow', async () => {
    const view = await open(filled(table));
    select(view, 1, 3);
    view.type('=A2');
    view.key('Enter');
    await view.settle(180);
    const clip = await cutTwo(view);
    select(view, 4, 1);
    await paste(view, clip, 180);
    expect(columnA(view)).toEqual(['', '', '', 'one', 'two', '']);
    expect(sheetOf(view, (model, sheet) => model.view(sheet).styleAt(4, 1))).toEqual({ bold: true });
    select(view, 1, 3);
    expect(view.bar().value).toBe('=A5');
    expect(marked(view)).toBe(false);
    expect(notices(view)).toEqual([]);
  });

  test('moves the cells to another sheet', async () => {
    const view = await open(
      filled((model, sheet) => {
        table(model, sheet);
        model.actions.addSheet('Other');
      }),
    );
    const clip = await cutTwo(view);
    fireEvent.click(view.getByRole('tab', { name: 'Other' }));
    await view.settle();
    expect(marked(view)).toBe(false);
    select(view, 4, 1);
    await paste(view, clip, 180);
    const held = view.serverModel((model) =>
      model.raw.order.map((sheet) => [1, 2, 4, 5].map((row) => model.view(sheet).cellAt(row, 1) ?? '')),
    );
    expect(held).toEqual([
      ['', '', '', ''],
      ['', '', 'one', 'two'],
    ]);
  });

  test('adds the rows a move needs', async () => {
    const view = await open(filled(table));
    const rows = sheetOf(view, (model, sheet) => model.view(sheet).rowCount);
    const clip = await cutTwo(view);
    fireEvent.change(view.nameBox(), { target: { value: `A${rows}` } });
    fireEvent.keyDown(view.nameBox(), { key: 'Enter' });
    await paste(view, clip, 180);
    expect(sheetOf(view, (model, sheet) => model.view(sheet).rowCount)).toBe(rows + 1);
    expect([view.stored(rows, 1), view.stored(rows + 1, 1), view.stored(1, 1)]).toEqual(['one', 'two', undefined]);
  });

  test('pastes once', async () => {
    const view = await open(filled(table));
    const clip = await cutTwo(view);
    select(view, 4, 1);
    await paste(view, clip, 180);
    const before = view.h.room.snapshot();
    select(view, 1, 2);
    await paste(view, clip);
    expect(view.h.room.snapshot()).toEqual(before);
    expect(callout(view)).toBe('Cut cells can be pasted once.');
  });

  test('stays when the move is refused', async () => {
    const view = await open(
      filled((model, sheet) => {
        table(model, sheet);
        model.actions.merge(sheet, { top: 5, left: 1, bottom: 5, right: 2 });
      }),
    );
    const clip = await cutTwo(view);
    // A4:A5 would take a part of the merged A5:B5.
    select(view, 4, 1);
    await paste(view, clip, 180);
    expect(callout(view) === null).toBe(false);
    expect([view.stored(1, 1), marked(view)]).toEqual(['one', true]);
    select(view, 3, 3);
    await paste(view, clip, 180);
    expect([view.stored(3, 3), view.stored(4, 3), view.stored(1, 1)]).toEqual(['one', 'two', undefined]);
  });

  test.each([
    ['Escape', (view: Mounted) => view.key('Escape')],
    [
      'an edit in a cut cell',
      (view: Mounted) => {
        select(view, 2, 1);
        view.key('F2');
        view.key('Escape');
      },
    ],
    [
      'a change of a cut cell',
      (view: Mounted) => {
        select(view, 2, 1);
        view.key('b', { ctrlKey: true });
      },
    ],
    [
      'another copy',
      (view: Mounted) => {
        select(view, 5, 5);
        copy(view);
      },
    ],
  ])('is over after %s', async (_what, end) => {
    const view = await open(filled(table));
    await cutTwo(view);
    expect(marked(view)).toBe(true);
    end(view);
    await view.settle();
    expect(marked(view)).toBe(false);
  });

  test('that was called off pastes as a copy and says so', async () => {
    const view = await open(filled(table));
    const clip = await cutTwo(view);
    view.key('Escape');
    select(view, 4, 1);
    await paste(view, clip);
    expect(columnA(view)).toEqual(['one', 'two', '', 'one', 'two', '']);
    expect(notices(view)).toEqual(['The cut was called off, so the cells were pasted as a copy.']);
  });

  test('stays through an edit outside it', async () => {
    const view = await open(filled(table));
    await cutTwo(view);
    select(view, 5, 5);
    view.type('near');
    view.key('Enter');
    await view.settle();
    expect(marked(view)).toBe(true);
  });

  test.each([
    ['another changed a cut cell', (model: Parameters<Fill>[0], sheet: string) => void model.actions.setCells(sheet, [[2, 1, 'new']]), ['one', 'new']],
    ['another deleted a cut row', (model: Parameters<Fill>[0], sheet: string) => void model.actions.deleteRows(sheet, 2, 2), ['one', '']],
  ])('pastes as a copy when %s', async (_what, write, left) => {
    const view = await open(filled(table));
    const grace = await other(view);
    const sheet = view.serverModel((model) => model.raw.order[0]);
    const clip = await cutTwo(view);
    await grace((model) => write(model, sheet));
    select(view, 4, 2);
    await paste(view, clip);
    // What was copied is written, and nothing is taken away.
    expect([view.stored(4, 2), view.stored(5, 2)]).toEqual(['one', 'two']);
    expect([view.stored(1, 1), view.stored(2, 1) ?? '']).toEqual(left);
    expect(notices(view)).toEqual([CHANGED]);
  });

  test('still moves the cells after another inserted a row above them', async () => {
    const view = await open(filled(table));
    const grace = await other(view);
    const sheet = view.serverModel((model) => model.raw.order[0]);
    const clip = await cutTwo(view);
    await grace((model) => void model.actions.insertRows(sheet, 1, 1));
    select(view, 5, 2);
    await paste(view, clip, 180);
    expect([view.stored(5, 2), view.stored(6, 2), view.stored(2, 1), view.stored(3, 1)]).toEqual(['one', 'two', undefined, undefined]);
    expect(notices(view)).toEqual([]);
  });

  test('is off when another changed a cell that a merge hides', async () => {
    const view = await open(
      filled((model, sheet) => {
        model.actions.setCells(sheet, [[1, 1, 'head'], [1, 2, 'hidden']]);
        model.actions.merge(sheet, { top: 1, left: 1, bottom: 1, right: 2 });
      }),
    );
    const grace = await other(view);
    const sheet = view.serverModel((model) => model.raw.order[0]);
    select(view, 1, 1);
    const clip = cut(view);
    await view.settle();
    await grace((model) => void model.actions.setCells(sheet, [[1, 2, 'newer']]));
    select(view, 4, 1);
    await paste(view, clip, 180);
    const hidden = sheetOf(view, (model) => model.raw.sheets.get(sheet)!.cells.get(`${model.view(sheet).rowAt(1)}:${model.view(sheet).colAt(2)}`));
    expect([view.stored(1, 1), hidden]).toEqual(['head', 'newer']);
    expect(notices(view)).toEqual([CHANGED]);
  });

  test('from another document is a copy', async () => {
    const view = await open(filled(table));
    const clip = elsewhere(await cutTwo(view));
    select(view, 4, 1);
    await paste(view, clip);
    expect(columnA(view)).toEqual(['one', 'two', '', 'one', 'two', '']);
    expect(notices(view)).toEqual([]);
  });

  test('is over when something else is pasted', async () => {
    const view = await open(filled(table));
    await cutTwo(view);
    expect(marked(view)).toBe(true);
    const clip = data({ 'text/plain': 'other' });
    select(view, 4, 1);
    await paste(view, clip);
    expect(marked(view)).toBe(false);
    expect([view.stored(1, 1), view.stored(4, 1)]).toEqual(['one', 'other']);
  });
});
