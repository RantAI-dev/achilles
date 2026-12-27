// The fill handle as a person works it: the drag, the double click and the two keys.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
import { PHONE_QUERY } from '../../../../../lib/phone';
import { at, useGridSize, type Mounted } from '../../screen/__tests__/support/mount';
import { rowHeader, surface } from '../../screen/__tests__/support/others';
import { both, column, columnOf, corner, cursorAt, drag, move, open, press, release, rowOf, said, select, selected } from './support';

useGridSize(beforeAll, afterAll);

const twoDown = () => open(column(1, 1, 2));
const UNTOUCHED = [1, 2, null, null, null, null];

describe('a drag of the handle', () => {
  test('down goes on, selects source and filled area together, and says it once', async () => {
    const view = await twoDown();
    select(view, 1, 1, 2, 1);
    await drag(view, [2, 1], [5, 1]);
    expect(columnOf(view, 1, 1, 6)).toEqual([1, 2, 3, 4, 5, null]);
    expect(selected(view)).toBe('A1:A5');
    expect(document.activeElement === view.input()).toBe(true);
    await view.settle(600);
    expect(said(view)).toContain('Filled A3 to A5');
    expect(said(view)).not.toContain('selected');
  });

  test('keeps the active cell', async () => {
    const view = await twoDown();
    view.click(2, 1);
    view.click(1, 1, { shiftKey: true });
    await drag(view, [2, 1], [4, 1]);
    expect(selected(view)).toBe('A1:A4');
    expect(view.bar().value).toBe('2');
  });

  test('up goes on in the other direction', async () => {
    const view = await open((model, sheet) => void model.actions.setCells(sheet, [[4, 1, 1], [5, 1, 2], [6, 1, 3]]));
    select(view, 4, 1, 6, 1);
    await drag(view, [6, 1], [1, 1]);
    expect(columnOf(view, 1, 1, 7)).toEqual([-2, -1, 0, 1, 2, 3, null]);
    expect(selected(view)).toBe('A1:A6');
  });

  test('right goes on along each row', async () => {
    const view = await open((model, sheet) => void model.actions.setCells(sheet, [[1, 1, 1], [1, 2, 2]]));
    select(view, 1, 1, 1, 2);
    await drag(view, [1, 2], [1, 5]);
    expect(rowOf(view, 1, 1, 6)).toEqual([1, 2, 3, 4, 5, null]);
    expect(selected(view)).toBe('A1:E1');
    await view.settle(600);
    expect(said(view)).toContain('Filled C1 to E1');
  });

  test('left goes on in the other direction', async () => {
    const view = await open((model, sheet) => void model.actions.setCells(sheet, [[2, 4, 1], [2, 5, 2]]));
    select(view, 2, 4, 2, 5);
    await drag(view, [2, 5], [2, 1]);
    expect(rowOf(view, 2, 1, 5)).toEqual([-2, -1, 0, 1, 2]);
  });

  test('each column is filled by itself', async () => {
    const view = await open(both(column(1, 1, 2), column(2, 10, 20), column(3, 'x')));
    select(view, 1, 1, 2, 3);
    await drag(view, [2, 3], [5, 3]);
    expect([1, 2, 3].map((col) => columnOf(view, col, 3, 5))).toEqual([[3, 4, 5], [30, 40, 50], ['x', null, 'x']]);
  });

  test('goes the way the pointer is further out', async () => {
    const view = await open(column(2, 'x', 'x'));
    view.click(2, 2);
    await drag(view, [2, 2], [6, 3]);
    expect([columnOf(view, 2, 3, 6), rowOf(view, 2, 3, 3)]).toEqual([['x', 'x', 'x', 'x'], [null]]);
    view.click(2, 2);
    await drag(view, [2, 2], [4, 4]);
    expect([rowOf(view, 2, 3, 4), rowOf(view, 4, 3, 4)]).toEqual([['x', 'x'], [null, null]]);
  });

  test('Escape calls it off', async () => {
    const view = await twoDown();
    select(view, 1, 1, 2, 1);
    press(view, 2, 1);
    move(view, at(5, 1));
    expect(fireEvent.keyDown(view.input(), { key: 'Escape' })).toBe(false);
    move(view, at(6, 1));
    release(view, at(6, 1));
    await view.settle();
    expect(columnOf(view, 1, 1, 6)).toEqual(UNTOUCHED);
    expect(selected(view)).toBe('A1:A2');
    // The next Tab does not leave the grid on account of this Escape.
    view.key('Tab');
    expect(selected(view)).toBe('A1:A2');
  });

  test.each(['pointerCancel', 'lostPointerCapture'] as const)('a lost pointer (%s) calls it off', async (lost) => {
    const view = await twoDown();
    select(view, 1, 1, 2, 1);
    press(view, 2, 1);
    move(view, at(5, 1));
    fireEvent[lost](surface(view), { pointerId: 1, pointerType: 'mouse' });
    move(view, at(6, 1));
    release(view, at(6, 1));
    await view.settle();
    expect(columnOf(view, 1, 1, 6)).toEqual(UNTOUCHED);
  });

  test('a key typed during it is not taken as input', async () => {
    const view = await twoDown();
    select(view, 1, 1, 2, 1);
    press(view, 2, 1);
    move(view, at(4, 1));
    expect(fireEvent.keyDown(view.input(), { key: 'ArrowDown' })).toBe(false);
    release(view, at(4, 1));
    await view.settle();
    expect(columnOf(view, 1, 3, 4)).toEqual([3, 4]);
  });

  test('back inside the source changes nothing', async () => {
    const view = await twoDown();
    select(view, 1, 1, 2, 1);
    press(view, 2, 1);
    move(view, at(5, 1));
    move(view, at(1, 1));
    release(view, at(1, 1));
    await view.settle();
    expect(columnOf(view, 1, 1, 6)).toEqual(UNTOUCHED);
    expect(selected(view)).toBe('A1:A2');
  });

  test('scrolls at the edge', async () => {
    const view = await open((model, sheet) => void model.actions.setCells(sheet, [[20, 1, 'x']]));
    view.click(20, 1);
    press(view, 20, 1);
    move(view, { clientX: 98, clientY: 520 });
    await view.settle(400);
    release(view, { clientX: 98, clientY: 520 });
    await view.settle();
    expect(columnOf(view, 1, 27, 28)).toEqual(['x', 'x']);
  });

  test('a drag from elsewhere in the cell selects as before', async () => {
    const view = await twoDown();
    fireEvent.pointerDown(surface(view), { ...at(1, 1), button: 0, pointerId: 1, pointerType: 'mouse' });
    move(view, at(3, 1));
    release(view, at(3, 1));
    expect(selected(view)).toBe('A1:A3');
    expect(columnOf(view, 1, 1, 6)).toEqual(UNTOUCHED);
  });
});

describe('Ctrl at the release', () => {
  const five = () => open(column(1, 5));

  test('counts one number up', async () => {
    const view = await five();
    await drag(view, [1, 1], [3, 1], { ctrlKey: true });
    expect(columnOf(view, 1, 1, 3)).toEqual([5, 6, 7]);
  });

  test('not when it was only held at the press, and not the Windows key', async () => {
    const view = await five();
    fireEvent.pointerDown(surface(view), { ...corner(1, 1), button: 0, pointerId: 1, pointerType: 'mouse', ctrlKey: true });
    move(view, at(3, 1));
    release(view, at(3, 1), { metaKey: true });
    await view.settle();
    expect(columnOf(view, 1, 1, 3)).toEqual([5, 5, 5]);
  });

  test('is Cmd on a Mac', async () => {
    const original = Object.getOwnPropertyDescriptor(navigator, 'platform');
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
    try {
      const view = await five();
      await drag(view, [1, 1], [3, 1], { metaKey: true });
      expect(columnOf(view, 1, 1, 3)).toEqual([5, 6, 7]);
    } finally {
      if (original) Object.defineProperty(navigator, 'platform', original);
      else Reflect.deleteProperty(navigator, 'platform');
    }
  });
});

describe('a double click on the handle', () => {
  const twice = async (view: Mounted, row: number, col: number) => {
    press(view, row, col);
    release(view, corner(row, col));
    press(view, row, col);
    release(view, corner(row, col));
    fireEvent.doubleClick(surface(view), corner(row, col));
    await view.settle();
  };

  test('fills down as far as the column to the left is filled', async () => {
    const view = await open(both(column(1, 1, 2, 3, 4, 5), column(2, 'Week 1'), column(3, 1, 2, 3)));
    view.click(1, 2);
    await twice(view, 1, 2);
    expect(columnOf(view, 2, 1, 6)).toEqual(['Week 1', 'Week 2', 'Week 3', 'Week 4', 'Week 5', null]);
    expect(selected(view)).toBe('B1:B5');
    expect(view.bar().value).toBe('Week 1');
  });

  test('takes the column to the right when the left one is empty below', async () => {
    const view = await open(both(column(1, 'head'), column(2, 7), column(3, 1, 2, 3, 4)));
    view.click(1, 2);
    await twice(view, 1, 2);
    expect(columnOf(view, 2, 1, 5)).toEqual([7, 7, 7, 7, null]);
  });

  test('does nothing without a neighbour', async () => {
    const view = await open(column(2, 7));
    view.click(1, 2);
    await twice(view, 1, 2);
    expect(columnOf(view, 2, 1, 3)).toEqual([7, null, null]);
    // No editor opened: the textarea holds its idle placeholder alone.
    expect(view.input().value).toBe('\u200B');
  });
});

describe('one date', () => {
  // The serial of 2026-12-30.
  const DAY = 46386;
  const dated = () =>
    open(
      both(column(1, 1, 2, 3), (model, sheet) => {
        model.actions.setCells(sheet, [[1, 2, DAY]]);
        model.actions.setStyle(sheet, { top: 1, left: 2, bottom: 1, right: 2 }, { numFmt: 'm/d/yyyy' });
      }),
    );

  test('goes on by a day when dragged', async () => {
    const view = await dated();
    view.click(1, 2);
    await drag(view, [1, 2], [3, 2]);
    expect(columnOf(view, 2, 1, 3)).toEqual([DAY, DAY + 1, DAY + 2]);
  });

  test('is copied with Ctrl', async () => {
    const view = await dated();
    view.click(1, 2);
    await drag(view, [1, 2], [3, 2], { ctrlKey: true });
    expect(columnOf(view, 2, 1, 3)).toEqual([DAY, DAY, DAY]);
  });

  test('goes on by a day on a double click of the handle', async () => {
    const view = await dated();
    view.click(1, 2);
    press(view, 1, 2);
    release(view, corner(1, 2));
    press(view, 1, 2);
    release(view, corner(1, 2));
    fireEvent.doubleClick(surface(view), corner(1, 2));
    await view.settle();
    expect(columnOf(view, 2, 1, 4)).toEqual([DAY, DAY + 1, DAY + 2, null]);
  });

  test('is copied by Ctrl+D', async () => {
    const view = await dated();
    select(view, 1, 2, 3, 2);
    view.key('d', { ctrlKey: true });
    await view.settle();
    expect(columnOf(view, 2, 1, 3)).toEqual([DAY, DAY, DAY]);
  });
});

/** True when the browser would still act on the key. */
const toBrowser = (view: Mounted, key: string, init: KeyboardEventInit = { ctrlKey: true }) =>
  fireEvent.keyDown(view.input(), { key, ...init });

describe('Ctrl+D and Ctrl+R', () => {
  test('Ctrl+D fills from the first row down, copying without counting', async () => {
    const view = await open(both(column(1, 'Week 1'), column(2, 5)));
    select(view, 1, 1, 3, 2);
    expect(toBrowser(view, 'd')).toBe(false);
    await view.settle();
    expect([columnOf(view, 1, 1, 4), columnOf(view, 2, 1, 4)]).toEqual([
      ['Week 1', 'Week 1', 'Week 1', null],
      [5, 5, 5, null],
    ]);
    expect(selected(view)).toBe('A1:B3');
    await view.settle(600);
    expect(said(view)).toContain('Filled A2 to B3');
  });

  test('Ctrl+R fills from the first column to the right', async () => {
    const view = await open((model, sheet) => void model.actions.setCells(sheet, [[1, 1, 'Mon'], [1, 2, 'old']]));
    select(view, 1, 1, 1, 3);
    expect(toBrowser(view, 'r')).toBe(false);
    await view.settle();
    expect(rowOf(view, 1, 1, 4)).toEqual(['Mon', 'Mon', 'Mon', null]);
  });

  test('one row takes the one above, one column the one to the left', async () => {
    const view = await open((model, sheet) => void model.actions.setCells(sheet, [[1, 2, 'up'], [3, 1, 'left']]));
    view.click(2, 2);
    toBrowser(view, 'd');
    await view.settle();
    view.click(3, 2);
    toBrowser(view, 'r');
    await view.settle();
    expect([columnOf(view, 2, 2, 3), selected(view)]).toEqual([['up', 'left'], 'B3']);
  });

  test('with nothing above or to the left the keys are still not the browser’s', async () => {
    const view = await open(column(1, 'x'));
    view.click(1, 1);
    expect([toBrowser(view, 'd'), toBrowser(view, 'r')]).toEqual([false, false]);
    await view.settle();
    expect(columnOf(view, 1, 1, 2)).toEqual(['x', null]);
  });

  test('during an edit they do nothing and stay with the grid', async () => {
    const view = await open(column(1, 'x'));
    view.click(2, 1);
    view.type('typed');
    expect([toBrowser(view, 'd'), toBrowser(view, 'r')]).toEqual([false, false]);
    await view.settle();
    expect(columnOf(view, 1, 1, 2)).toEqual(['x', null]);
    expect(view.input().value).toBe('typed');
  });
});

describe('no handle', () => {
  test('there is one over the corner of the selection', async () => {
    const view = await twoDown();
    select(view, 1, 1, 2, 1);
    expect(cursorAt(view, 2, 1)).toBe('crosshair');
    expect(cursorAt(view, 4, 3)).toBe('');
  });

  async function reads(view: Mounted) {
    view.click(1, 1);
    expect(cursorAt(view, 1, 1)).toBe('');
    press(view, 1, 1);
    move(view, at(3, 1));
    release(view, at(3, 1));
    fireEvent.doubleClick(surface(view), corner(1, 1));
    expect([toBrowser(view, 'd'), toBrowser(view, 'r')]).toEqual([true, true]);
    await view.settle();
    expect(columnOf(view, 1, 1, 3)).toEqual([1, 2, null]);
  }

  test('for a reader, who keeps the keys of the browser', async () => {
    const view = await twoDown();
    await act(() => void view.h.room.setRole('ada', 'viewer'));
    await view.settle();
    await reads(view);
  });

  test('on a phone', async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === PHONE_QUERY,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    try {
      await reads(await twoDown());
    } finally {
      window.matchMedia = original;
    }
  });

  test('for whole rows, whole columns or the whole sheet', async () => {
    const view = await twoDown();
    const pick = (point: { clientX: number; clientY: number }) => {
      fireEvent.pointerDown(surface(view), { ...point, button: 0, pointerId: 1, pointerType: 'mouse' });
      release(view, point);
    };
    pick(rowHeader(2));
    expect(cursorAt(view, 2, 10)).toBe('');
    pick({ clientX: at(1, 2).clientX, clientY: 12 });
    expect(cursorAt(view, 22, 2)).toBe('');
    pick({ clientX: 10, clientY: 12 });
    expect(cursorAt(view, 22, 10)).toBe('');
  });

  test('during an edit', async () => {
    const view = await twoDown();
    view.click(3, 3);
    view.type('x');
    expect(cursorAt(view, 3, 3)).not.toBe('crosshair');
  });
});
