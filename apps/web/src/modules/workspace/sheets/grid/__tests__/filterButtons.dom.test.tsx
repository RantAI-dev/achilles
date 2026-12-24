// The filter buttons of a header row: where they are painted, what a press and Alt+ArrowDown report.
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
import { selectCell } from '../selection';
import type { GridFilter } from '../types';
import { at, key, mount, type Setup } from './harness';
import { theme } from './paintScene';

let frames: FrameRequestCallback[] = [];
const realFrame = window.requestAnimationFrame;
const realCancel = window.cancelAnimationFrame;
beforeEach(() => {
  frames = [];
  window.requestAnimationFrame = (run) => frames.push(run);
  window.cancelAnimationFrame = (id) => void (frames[id - 1] = () => {});
});
afterEach(() => {
  window.requestAnimationFrame = realFrame;
  window.cancelAnimationFrame = realCancel;
});

// Row numbers are 40 wide, letters 24 high, cells 100 by 20: the button of B2 is 220..240 by 44..64.
const buttonOf = (row: number, col: number) => ({ clientX: 40 + col * 100 - 10, clientY: 24 + (row - 1) * 20 + 10 });

function setup(given: Setup = {}, filtered: number[] = []) {
  const open = mock();
  const filter: GridFilter = { row: 2, left: 2, right: 4, active: new Set(filtered), open };
  const h = mount({ ...given, props: { filter, ...given.props } });
  const surface = h.textarea.parentElement as HTMLElement;
  const paint = () => {
    for (let due = frames.splice(0); due.length; due = frames.splice(0)) act(() => due.forEach((run) => run(0)));
  };
  const drawn = () => {
    paint();
    h.drawn.calls.length = 0;
    h.controls.emit('cells');
    paint();
    return h.drawn.calls;
  };
  /** The x of the leftmost point of each funnel painted, with the colour it was filled with, if any. */
  const funnels = () => {
    const calls = drawn();
    const found: { x: number; fill: string | null }[] = [];
    calls.forEach((call, i) => {
      if (call.name !== 'closePath') return;
      const start = calls.slice(0, i).map((c) => c.name).lastIndexOf('beginPath');
      const points = calls.slice(start, i).filter((c) => c.name === 'moveTo' || c.name === 'lineTo');
      const filled = calls[i + 1]?.name === 'fill' ? calls[i + 1].fillStyle : null;
      found.push({ x: Math.min(...points.map((c) => c.args[0] as number)), fill: filled });
    });
    return found.sort((a, b) => a.x - b.x);
  };
  const mouse = (point: { clientX: number; clientY: number }) => ({ ...point, button: 0, pointerId: 1, pointerType: 'mouse' });
  const press = (point: { clientX: number; clientY: number }) => void fireEvent.pointerDown(surface, mouse(point));
  const move = (point: { clientX: number; clientY: number }) => void fireEvent.pointerMove(surface, mouse(point));
  const release = (point: { clientX: number; clientY: number }) => void fireEvent.pointerUp(surface, mouse(point));
  const click = (point: { clientX: number; clientY: number }) => {
    press(point);
    release(point);
  };
  const cursor = (point: { clientX: number; clientY: number }) => {
    move(point);
    return surface.style.cursor;
  };
  /** The column and box of each report. */
  const opened = () => open.mock.calls.map(([col, box]) => [col, box.x, box.y, box.width, box.height]);
  return { ...h, filter, open, opened, surface, paint, drawn, funnels, press, move, release, clickAt: click, cursor };
}

describe('the button of a header cell', () => {
  it('is painted in each header cell from the first column to the last, filled where there is a condition', () => {
    const h = setup({}, [3]);
    const painted = h.funnels();
    expect(painted.length).toBe(3);
    // Columns B, C and D, each at the right end of its cell.
    expect(painted.map((one) => Math.floor((one.x - 40) / 100))).toEqual([1, 2, 3]);
    // Without the app's CSS the accent reads as the text colour.
    expect(painted.map((one) => one.fill)).toEqual([null, theme.foreground, null]);
  });

  it('has a background under it, so that a long text does not run into it', () => {
    const h = setup({ sheet: { cells: { '2,2': { text: 'a very long header that runs on', kind: 'text', style: null } } } });
    const calls = h.drawn();
    const texts = calls.findIndex((c) => c.name === 'fillText' && String(c.args[0]).startsWith('a very long'));
    const under = calls.findIndex(
      (c, i) => i > texts && c.name === 'fillRect' && c.fillStyle === theme.background && (c.args[0] as number) >= 220 && (c.args[1] as number) >= 44 && (c.args[0] as number) < 240,
    );
    expect(texts).toBeGreaterThan(-1);
    expect(under).toBeGreaterThan(texts);
  });

  it('selects the cell on a press and reports the column and its place on the release', () => {
    const h = setup();
    h.press(buttonOf(2, 3));
    expect(h.selection()).toEqual(selectCell([], { row: 2, col: 3 }));
    expect(h.open).not.toHaveBeenCalled();
    h.release(buttonOf(2, 3));
    expect(h.opened()).toEqual([[3, 320, 44, 20, 20]]);
  });

  it('starts no selection drag and no edit', () => {
    const h = setup();
    h.press(buttonOf(2, 3));
    h.move(at(6, 5));
    h.release(at(6, 5));
    expect(h.selection()).toEqual(selectCell([], { row: 2, col: 3 }));
    expect(h.open).not.toHaveBeenCalled();
    fireEvent.doubleClick(h.surface, buttonOf(2, 3));
    expect(h.calls('start')).toEqual([]);
  });

  it('is not there outside the header row and its columns', () => {
    const h = setup();
    for (const point of [buttonOf(3, 3), buttonOf(2, 1), buttonOf(2, 5), { clientX: 250, clientY: 54 }]) h.clickAt(point);
    expect(h.open).not.toHaveBeenCalled();
  });

  it('is at least 20 pixels to press, also in a lower row', () => {
    const h = setup({ sheet: { rowSize: () => 12 } });
    // Row 2 lies from 36 to 48.
    h.clickAt({ clientX: 221, clientY: 33 });
    expect(h.opened()).toEqual([[2, 220, 32, 20, 20]]);
  });

  it('shows a pointer above it', () => {
    const h = setup();
    expect([h.cursor(buttonOf(2, 2)), h.cursor({ clientX: 219, clientY: 54 }), h.cursor(buttonOf(3, 2))]).toEqual(['pointer', '', '']);
  });

  it('is pressed with a finger', () => {
    const h = setup();
    const touch = { ...buttonOf(2, 4), pointerId: 7, pointerType: 'touch', button: 0 };
    fireEvent.pointerDown(h.surface, touch);
    fireEvent.pointerUp(h.surface, touch);
    expect(h.opened()).toEqual([[4, 420, 44, 20, 20]]);
    expect(h.selection()).toEqual(selectCell([], { row: 2, col: 4 }));
  });

  it('moves with a scrolled column and stays with a frozen row', () => {
    const h = setup({ sheet: { frozenRows: 2 } });
    h.scroller.scrollLeft = 150;
    h.scroller.scrollTop = 200;
    fireEvent.scroll(h.scroller);
    h.paint();
    // Column C is now 90..190; its button still reports from the second row.
    h.clickAt({ clientX: 180, clientY: 54 });
    expect(h.opened()).toEqual([[3, 170, 44, 20, 20]]);
    // Column B has gone under the row numbers.
    h.clickAt({ clientX: 80, clientY: 54 });
    expect(h.opened()).toEqual([[3, 170, 44, 20, 20], [2, 70, 44, 20, 20]]);
  });

  it('is not pressed where its column lies under the frozen ones', () => {
    const h = setup({ sheet: { frozenCols: 1 } });
    h.scroller.scrollLeft = 110;
    fireEvent.scroll(h.scroller);
    h.paint();
    // Column B would end at 130, which the frozen column A covers up to 140.
    h.clickAt({ clientX: 120, clientY: 54 });
    expect(h.open).not.toHaveBeenCalled();
    expect(h.funnels().length).toBe(2);
  });

  it('is reported by Alt and the arrow down on its cell', () => {
    const h = setup();
    key(h.textarea, 'ArrowDown', { altKey: true });
    expect(h.opened()).toEqual([[2, 220, 44, 20, 20]]);
    h.controls.set({ selection: selectCell([], { row: 3, col: 2 }) });
    key(h.textarea, 'ArrowDown', { altKey: true });
    expect(h.open).toHaveBeenCalledTimes(1);
  });

  it('reports nothing on a read-only grid, and is painted all the same', () => {
    const h = setup({ props: { readOnly: true } }, [2]);
    expect(h.funnels().length).toBe(3);
    expect(h.cursor(buttonOf(2, 2))).toBe('');
    h.clickAt(buttonOf(2, 2));
    key(h.textarea, 'ArrowDown', { altKey: true });
    expect(h.open).not.toHaveBeenCalled();
  });

  it('is said with the active cell, also after a change', () => {
    const h = setup();
    const said = () => h.textarea.getAttribute('aria-label');
    const cell = () => h.container.querySelector(`[id="${h.textarea.getAttribute('aria-activedescendant')}"]`)?.getAttribute('aria-label');
    expect(said()).toBe('B2, hello, filter button');
    expect(cell()).toBe('hello, filter button');
    h.controls.set({ filter: { ...h.filter, active: new Set([2]) } });
    expect(said()).toBe('B2, hello, filter button, filtered');
    expect(cell()).toBe('hello, filter button, filtered');
    h.controls.set({ filter: undefined });
    expect(said()).toBe('B2, hello');
    expect(cell() ?? null).toBeNull();
  });
});
