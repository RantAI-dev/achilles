/** A `SheetEditor` on sheets of default sizes, and what a person does with the fill handle. */
import { fireEvent } from '@testing-library/react';
import type { SheetModel } from '../../model/types';
import { at, mount, room, type MountOptions, type Mounted } from '../../screen/__tests__/support/mount';
import { surface } from '../../screen/__tests__/support/others';

export type Fill = (model: SheetModel, sheet: string) => void;

export const open = (fill: Fill = () => {}, options?: MountOptions): Promise<Mounted> =>
  mount(room((model) => fill(model, model.raw.order[0])), options);

/** A column, from row 1 on. */
export const column = (col: number, ...values: (number | string | boolean)[]): Fill => (model, sheet) =>
  void model.actions.setCells(sheet, values.map((value, i) => [i + 1, col, value] as const));

export const both =
  (...fills: Fill[]): Fill =>
  (model, sheet) => {
    for (const fill of fills) fill(model, sheet);
  };

export function select(view: Mounted, top: number, left: number, bottom = top, right = left): void {
  view.click(top, left);
  if (bottom !== top || right !== left) view.click(bottom, right, { shiftKey: true });
}

/** The lower right corner of a cell, where the handle of a selection that ends there is. */
export const corner = (row: number, col: number) => ({ clientX: 48 + col * 100, clientY: 24 + row * 21 });

export const pointer = (point: { clientX: number; clientY: number }, init: PointerEventInit = {}) => ({
  ...point,
  button: 0,
  pointerId: 1,
  pointerType: 'mouse',
  ...init,
});

export const press = (view: Mounted, row: number, col: number) => void fireEvent.pointerDown(surface(view), pointer(corner(row, col)));
export const move = (view: Mounted, point: { clientX: number; clientY: number }) => void fireEvent.pointerMove(surface(view), pointer(point));
export const release = (view: Mounted, point: { clientX: number; clientY: number }, init?: PointerEventInit) =>
  void fireEvent.pointerUp(surface(view), pointer(point, init));

/** The handle of the selection ending at `from` is taken to the middle of the cell `to`. */
export async function drag(view: Mounted, from: [number, number], to: [number, number], init?: PointerEventInit): Promise<void> {
  press(view, ...from);
  move(view, at(...to));
  release(view, at(...to), init);
  await view.settle();
}

/** The cursor over the lower right corner of a cell: 'crosshair' over a handle. */
export function cursorAt(view: Mounted, row: number, col: number): string {
  move(view, corner(row, col));
  return surface(view).style.cursor;
}

/** The stored contents of a column or a row, `null` for an empty place. */
export const columnOf = (view: Mounted, col: number, from: number, to: number) =>
  view.serverModel((model) => {
    const sheet = model.view(model.raw.order[0]);
    return Array.from({ length: to - from + 1 }, (_, i) => sheet.cellAt(from + i, col) ?? null);
  });

export const rowOf = (view: Mounted, row: number, from: number, to: number) =>
  view.serverModel((model) => {
    const sheet = model.view(model.raw.order[0]);
    return Array.from({ length: to - from + 1 }, (_, i) => sheet.cellAt(row, from + i) ?? null);
  });

/** What the name box says is selected. */
export const selected = (view: Mounted): string => view.nameBox().value;

/** What is said to a screen reader, apart from the cell itself. */
export const said = (view: Mounted): string =>
  [...view.container.querySelectorAll('[aria-live="polite"]')].map((region) => region.textContent).join(' ').trim();
