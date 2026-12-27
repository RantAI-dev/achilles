// A header edge dragged while another person inserts or deletes rows or columns before it.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { fireEvent } from '@testing-library/react';
import type { SheetModel } from '../../model/types';
import { at, mount, useGridSize, type Mounted } from './support/mount';
import { other, rowHeader, surface } from './support/others';

useGridSize(beforeAll, afterAll);

type Point = { clientX: number; clientY: number };
type Write = (model: SheetModel, sheet: string) => void;

const pointer = (point: Point) => ({ ...point, button: 0, pointerId: 1, pointerType: 'mouse' });

/** The lower edge of a row's number, and the right edge of a column's letter. */
const rowEdge = (row: number): Point => ({ clientX: 10, clientY: 24 + row * 21 });
const colEdge = (col: number): Point => ({ clientX: 48 + col * 100, clientY: 12 });

async function drag(view: Mounted, from: Point, by: Point, meanwhile: Write) {
  const grace = await other(view);
  const sheet = view.serverModel((model) => model.raw.order[0]);
  const to = pointer({ clientX: from.clientX + by.clientX, clientY: from.clientY + by.clientY });
  fireEvent.pointerDown(surface(view), pointer(from));
  await grace((model) => meanwhile(model, sheet));
  fireEvent.pointerMove(surface(view), to);
  fireEvent.pointerUp(surface(view), to);
  await view.settle(180);
}

const sizes = (view: Mounted, axis: 'row' | 'col') =>
  view.serverModel((model) => {
    const sheet = model.view(model.raw.order[0]);
    return Array.from({ length: 5 }, (_, i) => (axis === 'row' ? sheet.rowSize(i + 1) : sheet.colSize(i + 1)));
  });

const down = { clientX: 0, clientY: 30 };
const along = { clientX: 50, clientY: 0 };

describe('a drag of a header edge', () => {
  test('resizes the row it took, after another inserted a row above', async () => {
    const view = await mount();
    await drag(view, rowEdge(2), down, (model, sheet) => void model.actions.insertRows(sheet, 1, 1));
    expect(sizes(view, 'row')).toEqual([undefined, undefined, 51, undefined, undefined]);
  });

  test('resizes the column it took, after another inserted a column before it', async () => {
    const view = await mount();
    await drag(view, colEdge(2), along, (model, sheet) => void model.actions.insertCols(sheet, 1, 1));
    expect(sizes(view, 'col')).toEqual([undefined, undefined, 150, undefined, undefined]);
  });

  test('resizes the selected rows and not one that another put between them', async () => {
    const view = await mount();
    fireEvent.pointerDown(surface(view), pointer(rowHeader(2)));
    fireEvent.pointerUp(surface(view), pointer(rowHeader(2)));
    fireEvent.pointerDown(surface(view), { ...pointer(rowHeader(3)), shiftKey: true });
    fireEvent.pointerUp(surface(view), { ...pointer(rowHeader(3)), shiftKey: true });
    await drag(view, rowEdge(3), down, (model, sheet) => void model.actions.insertRows(sheet, 3, 1));
    expect(sizes(view, 'row')).toEqual([undefined, 51, undefined, 51, undefined]);
    // One step to undo.
    view.key('z', { ctrlKey: true });
    await view.settle(180);
    expect(sizes(view, 'row')).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  test('does nothing when the row it took is gone', async () => {
    const view = await mount();
    await drag(view, rowEdge(2), down, (model, sheet) => void model.actions.deleteRows(sheet, 2, 2));
    expect(sizes(view, 'row')).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(view.queryByRole('alert') === null).toBe(true);
  });
});
