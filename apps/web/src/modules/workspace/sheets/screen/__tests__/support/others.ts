/** A second person on the same document, and the pointer gestures on the headers of the grid. */
import { act, fireEvent } from '@testing-library/react';
import type { SheetModel } from '../../../model/types';
import { at, person, type Mounted } from './mount';

export async function other(view: Mounted) {
  const grace = await person(view.h, 'grace');
  return async (write: (model: SheetModel) => void) => {
    await act(() => void write(grace.model()));
    await view.settle(180);
  };
}

export const surface = (view: Mounted) => view.input().parentElement as HTMLElement;
export const rowHeader = (row: number) => ({ clientX: 10, clientY: at(row, 1).clientY });
export const openMenu = (view: Mounted, point: { clientX: number; clientY: number }) => void fireEvent.contextMenu(surface(view), point);
