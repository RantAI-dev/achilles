/** A `SheetEditor` with the clipboard of the app, and the events a browser hands it. */
import { fireEvent } from '@testing-library/react';
import { createSheetModel } from '../../model/sheetModel';
import type { SheetModel } from '../../model/types';
import { at, mount, room, type Mounted, type Room } from '../../screen/__tests__/support/mount';
import { surface } from '../../screen/__tests__/support/others';
import type { StandInText } from '../../screen/__tests__/support/standInText';
import { OWN_TYPE } from '../../clipboard/clipboard';
import { createSheetClipboard } from '../sheetClipboard';

export function data(types: Record<string, string> = {}): DataTransfer {
  const held = new Map(Object.entries(types));
  return {
    getData: (type: string) => held.get(type) ?? '',
    setData: (type: string, value: string) => void held.set(type, value),
    get types() {
      return [...held.keys()];
    },
  } as unknown as DataTransfer;
}

export const ownOf = (clip: DataTransfer) => JSON.parse(clip.getData(OWN_TYPE));

export type Fill = (model: SheetModel, sheet: string) => void;

export function filled(fill: Fill = () => {}, text?: StandInText): Room {
  return room((model) => fill(model, model.raw.order[0]), text);
}

export const open = (given: Room = filled(), userId?: string): Promise<Mounted> =>
  mount(given, { clipboard: createSheetClipboard(), userId });

export function select(view: Mounted, top: number, left: number, bottom = top, right = left): void {
  view.click(top, left);
  if (bottom !== top || right !== left) view.click(bottom, right, { shiftKey: true });
}

/** A click on the number or the letter of a line. */
export function header(view: Mounted, axis: 'row' | 'col', line: number, init: PointerEventInit = {}): void {
  const point = axis === 'row' ? { clientX: 10, clientY: at(line, 1).clientY } : { clientX: at(1, line).clientX, clientY: 12 };
  const press = { ...point, button: 0, pointerId: 1, pointerType: 'mouse', ...init };
  fireEvent.pointerDown(surface(view), press);
  fireEvent.pointerUp(surface(view), press);
}

export function copy(view: Mounted, kind: 'copy' | 'cut' = 'copy', clip = data()): DataTransfer {
  fireEvent[kind](view.input(), { clipboardData: clip });
  return clip;
}

export const cut = (view: Mounted) => copy(view, 'cut');

export async function paste(view: Mounted, clip: DataTransfer, ms = 40): Promise<void> {
  fireEvent.paste(view.input(), { clipboardData: clip });
  await view.settle(ms);
}

export const notices = (view: Mounted): string[] =>
  [...view.container.querySelectorAll('section[aria-label="Notices"] p')].map((p) => p.textContent ?? '');

export const callout = (view: Mounted): string | null => view.queryByRole('alert')?.textContent ?? null;

/** Reads the first sheet as the server holds it. */
export const sheetOf = <T>(view: Mounted, read: (model: SheetModel, sheet: string) => T): T =>
  view.serverModel((model) => read(model, model.raw.order[0]));

/** A model over a copy of the room's document, to see what a fill left. */
export const modelOf = (given: Room) => createSheetModel(given.h.room.doc, { editable: () => false });

/** The clipboard as it would be had it been copied in another document. */
export function elsewhere(clip: DataTransfer): DataTransfer {
  const own = ownOf(clip);
  own.source.document = 'another-document';
  clip.setData(OWN_TYPE, JSON.stringify(own));
  return clip;
}

/** The first cell of a rectangle of the shown grid, row by row. */
export const shownArea = (view: Mounted, top: number, left: number, bottom: number, right: number): string[][] =>
  Array.from({ length: bottom - top + 1 }, (_, r) => Array.from({ length: right - left + 1 }, (_, c) => view.cell(top + r, left + c)));
