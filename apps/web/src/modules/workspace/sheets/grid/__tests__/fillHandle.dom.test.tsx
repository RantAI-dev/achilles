// The handle on the canvas: where it is drawn and taken, what a drag of it outlines and reports.
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
import { selectCell, selectCols, selectRows } from '../selection';
import type { GridFill, GridSelection } from '../types';
import { at, click, key, mount, type Setup } from './harness';
import { theme } from './paintScene';
import { model } from './sheetModel';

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

const calls = () => ({ start: mock(), drag: mock(), down: mock(), key: mock() }) satisfies GridFill;

function setup(given: Setup = {}) {
  const fill = calls();
  const h = mount({ ...given, props: { fill, ...given.props } });
  const surface = h.textarea.parentElement as HTMLElement;
  const paint = () => {
    for (let due = frames.splice(0); due.length; due = frames.splice(0)) act(() => due.forEach((run) => run(0)));
  };
  /** Draws one frame anew and answers what was drawn. */
  const redrawn = () => {
    paint();
    h.drawn.calls.length = 0;
    h.controls.emit('cells');
    paint();
    return h.drawn.calls;
  };
  const handles = () =>
    redrawn()
      .filter((call) => call.name === 'fillRect' && call.fillStyle === theme.foreground && call.args[2] === 7 && call.args[3] === 7)
      .map((call) => call.args.slice(0, 2));
  const outlines = () =>
    redrawn()
      .filter((call) => call.name === 'strokeRect' && call.dash.length)
      .map((call) => call.args);
  const point = (x: number, y: number) => ({ clientX: x, clientY: y, button: 0, pointerId: 1, pointerType: 'mouse' });
  const press = (x: number, y: number) => void fireEvent.pointerDown(surface, point(x, y));
  const move = (x: number, y: number) => void fireEvent.pointerMove(surface, point(x, y));
  const release = (x: number, y: number) => void fireEvent.pointerUp(surface, point(x, y));
  const cursor = (x: number, y: number) => {
    move(x, y);
    return surface.style.cursor;
  };
  const select = (selection: GridSelection) => h.controls.set({ selection });
  return { ...h, fill, surface, paint, handles, outlines, press, move, release, cursor, select };
}

const cell = (row: number, col: number) => selectCell([], { row, col });
const range = (top: number, left: number, bottom: number, right: number): GridSelection => ({
  ...cell(top, left),
  area: { top, left, bottom, right },
});

// The harness draws B2 as selected: row numbers 40 wide, letters 24 high, cells 100 by 20.
const CORNER = [240, 64] as const;

describe('the handle', () => {
  it('is drawn at the lower right corner of the selection', () => {
    const h = setup();
    expect(h.handles()).toEqual([[236, 60]]);
    h.select(range(2, 2, 4, 3));
    expect(h.handles()).toEqual([[336, 100]]);
  });

  it('is easier to hit than to see, and shows a crosshair', () => {
    const h = setup();
    expect([h.cursor(...CORNER), h.cursor(245, 69), h.cursor(235, 59)]).toEqual(['crosshair', 'crosshair', 'crosshair']);
    expect([h.cursor(252, 64), h.cursor(240, 76), h.cursor(200, 50)]).toEqual(['', '', '']);
  });

  it.each([
    ['for a reader', { readOnly: true }],
    ['without anyone to fill', { fill: undefined }],
  ])('is not there %s', (_when, props) => {
    const h = setup({ props });
    expect([h.handles(), h.cursor(...CORNER)]).toEqual([[], '']);
  });

  it('is not there during an edit', () => {
    const h = setup();
    h.controls.set({ edit: { at: { row: 2, col: 2 }, text: 'x', from: 'cell' } });
    expect([h.handles(), h.cursor(...CORNER)]).toEqual([[], '']);
  });

  it('is not there for whole rows, whole columns or the whole sheet', () => {
    const sheet = model({ rows: 5, cols: 4 });
    const h = setup({ sheet: { rows: 5, cols: 4 } });
    h.select(selectRows(sheet, 2, 2));
    expect(h.handles()).toEqual([]);
    h.select(selectCols(sheet, 2, 2));
    expect(h.handles()).toEqual([]);
    h.select({ ...range(1, 1, 5, 4), whole: 'all' });
    expect(h.handles()).toEqual([]);
  });

  it('is not there when its corner is out of view', () => {
    const h = setup({ select: [1, 1] });
    h.select(range(2, 2, 2, 6));
    expect(h.handles()).toEqual([]);
    h.select(cell(30, 1));
    expect(h.handles()).toEqual([]);
    h.select(cell(1, 1));
    h.scroller.scrollTop = 60;
    fireEvent.scroll(h.scroller);
    expect(h.handles()).toEqual([]);
  });

  it('is not there under the edge of the frozen lines', () => {
    const h = setup({ sheet: { frozenRows: 1, frozenCols: 1 }, select: [3, 3] });
    expect(h.handles()).toHaveLength(1);
    h.scroller.scrollTop = 45;
    fireEvent.scroll(h.scroller);
    expect(h.handles()).toEqual([]);
    // A frozen cell's handle stays where it is.
    h.select(cell(1, 1));
    expect(h.handles()).toEqual([[136, 40]]);
  });
});

describe('a drag of the handle', () => {
  it.each([
    ['down', at(5, 2), 'down', 5, [140, 64, 99, 59]],
    ['right', at(2, 5), 'right', 5, [240, 44, 299, 19]],
    ['up', at(1, 2), 'up', 1, [140, 24, 99, 19]],
    ['left', at(2, 1), 'left', 1, [40, 44, 99, 19]],
  ] as const)('%s outlines what will be filled and reports it', (_name, to, direction, line, box) => {
    const h = setup();
    h.press(...CORNER);
    expect(h.fill.start.mock.calls).toEqual([[{ top: 2, left: 2, bottom: 2, right: 2 }]]);
    h.move(to.clientX, to.clientY);
    expect(h.outlines()).toEqual([box]);
    h.release(to.clientX, to.clientY);
    expect(h.fill.drag.mock.calls).toEqual([[direction, line, false]]);
    expect(h.outlines()).toEqual([]);
    expect(h.calls('select')).toEqual([]);
  });

  it('reports nothing from inside the source', () => {
    const h = setup();
    h.press(...CORNER);
    h.move(at(5, 2).clientX, at(5, 2).clientY);
    h.move(200, 50);
    expect(h.outlines()).toEqual([]);
    h.release(200, 50);
    expect(h.fill.drag).not.toHaveBeenCalled();
  });

  it('goes no further than the sheet', () => {
    const h = setup({ sheet: { rows: 4, cols: 3 } });
    h.press(...CORNER);
    h.release(150, 900);
    expect(h.fill.drag.mock.calls).toEqual([['down', 4, false]]);
    h.press(...CORNER);
    h.release(900, 50);
    expect(h.fill.drag.mock.calls[1]).toEqual(['right', 3, false]);
  });

  it('follows the selection when lines move under it', () => {
    const h = setup();
    h.press(...CORNER);
    h.move(at(5, 2).clientX, at(5, 2).clientY);
    h.select(cell(3, 2));
    expect(h.outlines()).toEqual([[140, 84, 99, 39]]);
  });

  it('is called off by Escape, which goes no further', () => {
    const h = setup();
    const outside = mock();
    h.surface.addEventListener('keydown', outside);
    h.press(...CORNER);
    h.move(at(5, 2).clientX, at(5, 2).clientY);
    expect(key(h.textarea, 'Escape')).toBe(false);
    expect(outside).not.toHaveBeenCalled();
    expect(h.outlines()).toEqual([]);
    h.release(at(5, 2).clientX, at(5, 2).clientY);
    expect(h.fill.drag).not.toHaveBeenCalled();
    // And the keys are the grid's own again.
    key(h.textarea, 'ArrowDown');
    expect(h.calls('select')).toHaveLength(1);
  });

  it('is left to the menu by another button', () => {
    const h = setup();
    h.press(...CORNER);
    fireEvent.contextMenu(h.surface, { clientX: 150, clientY: 110 });
    h.release(at(5, 2).clientX, at(5, 2).clientY);
    expect(h.fill.drag).not.toHaveBeenCalled();
  });

  it('gives a double click to the one who fills, not to the cell', () => {
    const h = setup();
    click(h.surface, { clientX: CORNER[0], clientY: CORNER[1] });
    fireEvent.doubleClick(h.surface, { clientX: CORNER[0], clientY: CORNER[1] });
    expect(h.fill.down).toHaveBeenCalledTimes(1);
    expect(h.calls('start')).toEqual([]);
  });
});

describe('Ctrl+D and Ctrl+R', () => {
  it('ask for a fill and stay from the browser', () => {
    const h = setup();
    expect([key(h.textarea, 'd', { ctrlKey: true }), key(h.textarea, 'r', { ctrlKey: true })]).toEqual([false, false]);
    expect(h.fill.key.mock.calls).toEqual([['down'], ['right']]);
  });

  it('are the browser’s for a reader, and with Shift', () => {
    const h = setup();
    expect(key(h.textarea, 'R', { ctrlKey: true, shiftKey: true })).toBe(true);
    h.controls.set({ readOnly: true });
    expect([key(h.textarea, 'd', { ctrlKey: true }), key(h.textarea, 'r', { ctrlKey: true })]).toEqual([true, true]);
    expect(h.fill.key).not.toHaveBeenCalled();
  });
});
