import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
import { SCROLL_CAP } from '../scrollMap';
import { selectRange, selectRows } from '../selection';
import { at, click, drag, HEIGHT, key, mount, type, wait, WIDTH, type Harness } from './harness';
import { theme } from './paintScene';
import { model } from './sheetModel';

const IDLE = '\u200B';
const area = (h: Harness) => {
  const a = h.selection().area;
  return [a.top, a.left, a.bottom, a.right];
};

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
/** Runs what was asked of the next frame, and says how often a frame was asked for. */
const paintNow = () => {
  const due = frames.splice(0);
  act(() => due.forEach((run) => run(0)));
  return due.length;
};

describe('drawing', () => {
  it('happens once per frame however many changes arrive', () => {
    const h = mount();
    paintNow();
    h.drawn.calls.length = 0;
    for (let i = 0; i < 20; i++) h.controls.emit('cells');
    h.controls.emit('layout');
    fireEvent.scroll(h.scroller);
    expect(paintNow()).toBe(1);
    expect(h.drawn.calls.filter((c) => c.name === 'setTransform')).toHaveLength(1);
  });

  it('reads the theme again when it changes', async () => {
    const h = mount();
    paintNow();
    expect(h.drawn.calls.some((c) => c.fillStyle === theme.background)).toBe(true);
    const root = h.container.firstElementChild as HTMLElement;
    root.style.setProperty('--background', '#141414');
    h.drawn.calls.length = 0;
    await act(async () => {
      document.documentElement.classList.add('dark');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    paintNow();
    document.documentElement.classList.remove('dark');
    expect(h.drawn.calls.some((c) => c.name === 'fillRect' && c.fillStyle === '#141414')).toBe(true);
  });

  it('sizes the canvas and a spacer for the whole sheet', () => {
    const h = mount();
    paintNow();
    expect(h.canvas.width).toBe(WIDTH);
    expect(h.canvas.height).toBe(HEIGHT);
    const spacer = h.scroller.firstElementChild as HTMLElement;
    expect(spacer.style.width).toBe(`${40 + 26 * 100}px`);
    expect(spacer.style.height).toBe(`${24 + 100 * 20}px`);
  });
});

describe('scrolling', () => {
  it('reveals a cell and gives its place on screen', () => {
    const h = mount();
    act(() => h.handle().reveal({ row: 50, col: 10 }));
    expect(h.scroller.scrollTop).toBe(50 * 20 - (HEIGHT - 24));
    expect(h.scroller.scrollLeft).toBe(10 * 100 - (WIDTH - 40));
    const rect = h.handle().rectOf({ top: 50, left: 10, bottom: 50, right: 10 });
    expect([rect?.x, rect?.y, rect?.width, rect?.height]).toEqual([WIDTH - 100, HEIGHT - 20, 100, 20]);
    expect(h.handle().rectOf({ top: 1, left: 1, bottom: 1, right: 1 })).toBeNull();
  });

  it('reaches the last row of a sheet taller than the cap and still steps by one row', () => {
    const rows = 200_000;
    const size = 400;
    const h = mount({ sheet: { rows, rowSize: () => size }, select: [rows, 1] });
    const spacer = h.scroller.firstElementChild as HTMLElement;
    expect(parseFloat(spacer.style.height)).toBeLessThanOrEqual(SCROLL_CAP + 24);
    const rectOf = (row: number) => h.handle().rectOf({ top: row, left: 1, bottom: row, right: 1 });
    act(() => h.handle().reveal({ row: rows, col: 1 }));
    fireEvent.scroll(h.scroller);
    expect(rectOf(rows)?.height).toBeGreaterThan(0);
    expect(rectOf(rows)!.y + rectOf(rows)!.height).toBe(HEIGHT);
    act(() => h.handle().reveal({ row: rows - 1, col: 1 }));
    fireEvent.scroll(h.scroller);
    expect(rectOf(rows - 1)!.y).toBe(24);
    // Dragging the scrollbar to the top and the bottom reaches both ends.
    h.scroller.scrollTop = 0;
    fireEvent.scroll(h.scroller);
    expect(rectOf(1)!.y).toBe(24);
    h.scroller.scrollTop = SCROLL_CAP - (HEIGHT - 24);
    fireEvent.scroll(h.scroller);
    expect(rectOf(rows)!.y + rectOf(rows)!.height).toBe(HEIGHT);
  });

  it('follows the keyboard', () => {
    const h = mount({ select: [10, 1] });
    key(h.textarea, 'ArrowDown');
    expect(h.scroller.scrollTop).toBe(11 * 20 - (HEIGHT - 24));
  });
});

describe('pointer selection', () => {
  it('selects with a click, a drag and Shift', () => {
    const h = mount();
    click(h.canvas, at(3, 2));
    expect(area(h)).toEqual([3, 2, 3, 2]);
    expect(document.activeElement).toBe(h.textarea);
    drag(h.canvas, at(2, 1), at(4, 3));
    expect(area(h)).toEqual([2, 1, 4, 3]);
    expect(h.selection().active).toEqual({ row: 2, col: 1 });
    click(h.canvas, at(6, 2), { shiftKey: true });
    expect(area(h)).toEqual([2, 1, 6, 2]);
    expect(h.selection().active).toEqual({ row: 2, col: 1 });
  });

  it('selects whole columns and rows by their headers, and all by the corner', () => {
    const h = mount();
    drag(h.canvas, { clientX: 190, clientY: 10 }, { clientX: 290, clientY: 10 });
    expect([h.selection().whole, ...area(h)]).toEqual(['cols', 1, 2, 100, 3]);
    drag(h.canvas, { clientX: 10, clientY: 54 }, { clientX: 10, clientY: 74 });
    expect([h.selection().whole, ...area(h)]).toEqual(['rows', 2, 1, 3, 26]);
    click(h.canvas, { clientX: 10, clientY: 10 });
    expect([h.selection().whole, ...area(h)]).toEqual(['all', 1, 1, 100, 26]);
  });

  it('grows over a merge', () => {
    const h = mount({ sheet: { merges: [{ top: 4, left: 2, bottom: 5, right: 3 }] } });
    drag(h.canvas, at(3, 1), at(4, 2));
    expect(area(h)).toEqual([3, 1, 5, 3]);
  });

  it('scrolls when a drag passes the edge', async () => {
    const h = mount();
    fireEvent.pointerDown(h.canvas, { ...at(2, 2), button: 0, pointerId: 1 });
    fireEvent.pointerMove(h.canvas, { clientX: 200, clientY: HEIGHT + 40, pointerId: 1 });
    await wait(120);
    fireEvent.pointerUp(h.canvas, { clientX: 200, clientY: HEIGHT + 40, pointerId: 1 });
    expect(h.scroller.scrollTop).toBeGreaterThan(40);
    expect(h.selection().area.bottom).toBeGreaterThan(11);
    const stopped = h.scroller.scrollTop;
    await wait(80);
    expect(h.scroller.scrollTop).toBe(stopped);
  });
});

describe('typing', () => {
  it('starts an edit with the letter and never sends the placeholder', () => {
    const h = mount();
    expect(h.textarea.value).toBe(IDLE);
    type(h.textarea, `a`);
    type(h.textarea, 'ab');
    expect(h.calls('start')).toEqual([[{ row: 2, col: 2 }, 'a']]);
    expect(h.calls('text')).toEqual([['ab']]);
    key(h.textarea, 'Escape');
    expect(h.calls('cancel')).toHaveLength(1);
    expect(h.textarea.value).toBe(IDLE);
  });

  it('commits a typed edit with an arrow and moves', () => {
    const h = mount();
    type(h.textarea, 'a');
    key(h.textarea, 'ArrowRight');
    expect(h.calls('commit')).toEqual([['right']]);
    expect(area(h)).toEqual([2, 3, 2, 3]);
  });

  it('edits the present content with F2, where arrows move the caret', () => {
    const h = mount();
    key(h.textarea, 'F2');
    expect(h.calls('start')).toEqual([[{ row: 2, col: 2 }, null]]);
    expect(h.textarea.value).toBe('hello');
    expect(h.textarea.selectionStart).toBe(5);
    key(h.textarea, 'ArrowRight');
    expect(h.calls('commit')).toHaveLength(0);
    key(h.textarea, 'Enter');
    expect(h.calls('commit')).toEqual([['down']]);
    expect(area(h)).toEqual([3, 2, 3, 2]);
  });

  it('edits with a double click', () => {
    const h = mount();
    click(h.canvas, at(3, 3));
    fireEvent.doubleClick(h.canvas, at(3, 3));
    expect(h.calls('start')).toEqual([[{ row: 3, col: 3 }, null]]);
    expect(h.textarea.value).toBe('x');
  });

  it('breaks a line with Alt+Enter', () => {
    const h = mount();
    key(h.textarea, 'F2');
    key(h.textarea, 'Enter', { altKey: true });
    expect(h.edit()?.text).toBe('hello\n');
    expect(h.calls('commit')).toHaveLength(0);
  });

  it('commits before a click elsewhere selects', () => {
    const h = mount();
    type(h.textarea, 'a');
    click(h.canvas, at(4, 4));
    expect(h.log.map(([name]) => name).filter((n) => n !== 'text')).toEqual(['start', 'commit', 'select']);
    expect(h.calls('commit')).toEqual([['stay']]);
  });

  it('keeps text and focus when the cell scrolls away, and scrolls back on typing', () => {
    const h = mount();
    h.textarea.focus();
    type(h.textarea, 'a');
    h.scroller.scrollTop = 1000;
    fireEvent.scroll(h.scroller);
    paintNow();
    expect(document.activeElement).toBe(h.textarea);
    expect(h.textarea.value).toBe('a');
    expect(h.textarea.style.opacity).toBe('0');
    expect(parseFloat(h.textarea.style.top)).toBeGreaterThanOrEqual(24);
    expect(parseFloat(h.textarea.style.top) + parseFloat(h.textarea.style.height)).toBeLessThanOrEqual(HEIGHT);
    type(h.textarea, 'ab');
    expect(h.scroller.scrollTop).toBe(20);
  });

  it('takes the height the browser needs, which breaks lines at words', () => {
    const h = mount();
    Object.defineProperty(h.textarea, 'scrollHeight', { configurable: true, get: () => 90 });
    type(h.textarea, 'some words');
    paintNow();
    expect(h.textarea.style.height).toBe('90px');
  });

  it('grows with its text and stays within the view', () => {
    const h = mount();
    type(h.textarea, 'x'.repeat(30));
    paintNow();
    expect(h.textarea.style.left).toBe('140px');
    expect(parseFloat(h.textarea.style.width)).toBeGreaterThan(100);
    type(h.textarea, 'x'.repeat(300));
    paintNow();
    expect(140 + parseFloat(h.textarea.style.width)).toBeLessThanOrEqual(WIDTH);
    expect(parseFloat(h.textarea.style.height)).toBeGreaterThan(20);
  });
});

describe('input methods', () => {
  it('neither cuts nor doubles a composition', async () => {
    const h = mount();
    fireEvent.compositionStart(h.textarea);
    expect(h.calls('start')).toEqual([[{ row: 2, col: 2 }, '']]);
    // The textarea is left alone while the input method holds it.
    expect(h.textarea.value).toBe(IDLE);
    type(h.textarea, 'ｎ');
    type(h.textarea, 'に');
    key(h.textarea, 'Enter', { isComposing: true });
    key(h.textarea, 'ArrowDown', { keyCode: 229 });
    expect(h.calls('commit')).toHaveLength(0);
    fireEvent.compositionEnd(h.textarea);
    // Safari sends the confirming Enter after the composition ended, without a mark.
    key(h.textarea, 'Enter');
    expect(h.calls('commit')).toHaveLength(0);
    expect(h.edit()?.text).toBe('に');
    expect(h.textarea.value).toBe('に');
    await wait(20);
    key(h.textarea, 'Enter');
    expect(h.calls('commit')).toEqual([['down']]);
  });

  it('drops the placeholder a composition did not replace', () => {
    const h = mount();
    fireEvent.compositionStart(h.textarea);
    type(h.textarea, `${IDLE}に`);
    expect(h.edit()?.text).toBe('に');
    fireEvent.compositionEnd(h.textarea);
    expect(h.textarea.value).toBe('に');
  });

  it('keeps a change from outside that arrives during a composition', () => {
    const h = mount();
    type(h.textarea, '=A1+');
    fireEvent.compositionStart(h.textarea);
    type(h.textarea, '=A1+に');
    h.controls.set({ edit: { at: { row: 2, col: 2 }, text: '=A2+', from: 'cell' } });
    expect(h.textarea.value).toBe('=A1+に');
    type(h.textarea, '=A1+にほ');
    expect(h.edit()?.text).toBe('=A2+にほ');
    fireEvent.compositionEnd(h.textarea);
    expect(h.textarea.value).toBe('=A2+にほ');
  });
});

describe('changes from outside while editing', () => {
  it('follows the cell without a commit, with the same text and caret', () => {
    const h = mount();
    key(h.textarea, 'F2');
    h.textarea.setSelectionRange(2, 2);
    paintNow();
    const before = h.textarea;
    h.controls.set({ edit: { at: { row: 3, col: 2 }, text: 'hello', from: 'cell' } });
    paintNow();
    expect(h.container.querySelector('textarea')).toBe(before);
    expect(before.style.top).toBe('64px');
    expect(before.value).toBe('hello');
    expect(before.selectionStart).toBe(2);
    expect(h.calls('commit')).toHaveLength(0);
  });

  it('keeps the caret by the nearer end of a rewritten text', () => {
    const h = mount();
    type(h.textarea, '=A1+B1');
    h.controls.set({ edit: { at: { row: 2, col: 2 }, text: '=A10+B1', from: 'cell' } });
    expect(h.textarea.value).toBe('=A10+B1');
    expect(h.textarea.selectionStart).toBe(7);
  });

  it('shows an edit of the formula bar without taking the focus', () => {
    const h = mount();
    h.controls.set({ edit: { at: { row: 2, col: 2 }, text: 'from the bar', from: 'bar' } });
    paintNow();
    expect(h.textarea.value).toBe('from the bar');
    expect(h.textarea.style.opacity).toBe('1');
    expect(document.activeElement).not.toBe(h.textarea);
  });
});

describe('Tab and Enter', () => {
  it('forget the start column when the parent moves the selection', () => {
    const h = mount();
    key(h.textarea, 'Tab');
    h.controls.set({ selection: selectRange([], { row: 5, col: 5 }, { row: 5, col: 5 }) });
    key(h.textarea, 'Enter');
    expect(area(h)).toEqual([6, 5, 6, 5]);
  });
});

describe('pointing at a reference', () => {
  it('reports a click, a drag and the arrows, and leaves the selection', () => {
    const h = mount();
    type(h.textarea, '=');
    h.controls.set({ pointing: true });
    drag(h.canvas, at(4, 1), at(5, 2));
    expect(h.calls('point')).toEqual([
      [{ top: 4, left: 1, bottom: 4, right: 1 }, false],
      [{ top: 4, left: 1, bottom: 5, right: 2 }, false],
      [{ top: 4, left: 1, bottom: 5, right: 2 }, true],
    ]);
    key(h.textarea, 'ArrowDown');
    expect(h.calls('point').at(-1)).toEqual([{ top: 5, left: 1, bottom: 5, right: 1 }, true]);
    expect(h.calls('select')).toHaveLength(0);
    expect(h.calls('commit')).toHaveLength(0);
    h.drawn.calls.length = 0;
    paintNow();
    expect(h.drawn.calls.some((c) => c.name === 'strokeRect' && c.dash.length > 0)).toBe(true);
  });
});

describe('keys and the clipboard', () => {
  it('passes on clearing, shortcuts, undo and redo', () => {
    const h = mount();
    key(h.textarea, 'Delete');
    key(h.textarea, 'b', { ctrlKey: true });
    key(h.textarea, 'z', { ctrlKey: true });
    key(h.textarea, 'y', { ctrlKey: true });
    expect(h.log.map(([name]) => name)).toEqual(['clear', 'shortcut', 'undo', 'redo']);
  });

  it('lets Tab leave after Escape', () => {
    const h = mount();
    expect(key(h.textarea, 'Tab')).toBe(false);
    key(h.textarea, 'Escape');
    key(h.textarea, 'Shift', { shiftKey: true });
    expect(key(h.textarea, 'Tab', { shiftKey: true })).toBe(true);
    expect(key(h.textarea, 'Tab')).toBe(true);
    key(h.textarea, 'ArrowDown');
    expect(key(h.textarea, 'Tab')).toBe(false);
  });

  it('gives copy, cut and paste their native events, with a selection to copy from', () => {
    const h = mount();
    h.textarea.focus();
    expect([h.textarea.selectionStart, h.textarea.selectionEnd]).toEqual([0, 1]);
    fireEvent.copy(h.textarea);
    fireEvent.cut(h.textarea);
    fireEvent.paste(h.textarea);
    expect(h.calls('copy')[0][0]).toBeInstanceOf(Event);
    expect([h.calls('cut').length, h.calls('paste').length]).toEqual([1, 1]);
  });

  it('leaves them to the textarea while editing', () => {
    const h = mount();
    key(h.textarea, 'F2');
    fireEvent.copy(h.textarea);
    fireEvent.paste(h.textarea);
    expect(h.calls('copy')).toHaveLength(0);
    expect(h.calls('paste')).toHaveLength(0);
  });
});

describe('read only', () => {
  it('selects and copies, and changes nothing', () => {
    const h = mount({ props: { readOnly: true } });
    expect(h.textarea.readOnly).toBe(true);
    expect(h.textarea.inputMode).toBe('none');
    type(h.textarea, 'a');
    fireEvent.compositionStart(h.textarea);
    fireEvent.compositionEnd(h.textarea);
    for (const value of ['F2', 'Delete']) key(h.textarea, value);
    fireEvent.cut(h.textarea);
    fireEvent.paste(h.textarea);
    fireEvent.doubleClick(h.canvas, at(2, 2));
    drag(h.canvas, { clientX: 140, clientY: 10 }, { clientX: 190, clientY: 10 });
    fireEvent.doubleClick(h.canvas, { clientX: 140, clientY: 10 });
    for (const name of ['start', 'clear', 'cut', 'paste', 'resize', 'autosize']) expect([name, h.calls(name)]).toEqual([name, []]);
    fireEvent.copy(h.textarea);
    expect(h.calls('copy')).toHaveLength(1);
    click(h.canvas, at(3, 3));
    expect(area(h)).toEqual([3, 3, 3, 3]);
  });
});

describe('resizing', () => {
  const edge = { clientX: 40 + 200 + 3, clientY: 10 };

  it('drags the edge of a header', () => {
    const h = mount();
    // Grabbed 3 px past the edge, which therefore stays 3 px behind the pointer.
    drag(h.canvas, edge, { clientX: 40 + 253, clientY: 10 });
    expect(h.calls('resize')).toEqual([['col', 2, 2, 150]]);
    drag(h.canvas, { clientX: 10, clientY: 24 + 40 }, { clientX: 10, clientY: 24 + 70 });
    expect(h.calls('resize').at(-1)).toEqual(['row', 2, 2, 50]);
    expect(h.calls('select')).toHaveLength(0);
  });

  it('resizes all selected ones, and sizes them to fit on a double click', () => {
    const h = mount();
    drag(h.canvas, { clientX: 90, clientY: 10 }, { clientX: 290, clientY: 10 });
    drag(h.canvas, edge, { clientX: 40 + 233, clientY: 10 });
    expect(h.calls('resize')).toEqual([['col', 1, 3, 130]]);
    fireEvent.doubleClick(h.canvas, edge);
    expect(h.calls('autosize')).toEqual([['col', 1, 3]]);
  });

  it('does nothing for a click on an edge', () => {
    const h = mount();
    click(h.canvas, edge);
    expect(h.calls('resize')).toHaveLength(0);
  });
});

describe('menu', () => {
  it('selects first when the click is outside the selection', () => {
    const h = mount();
    fireEvent.contextMenu(h.canvas, at(4, 4));
    expect(area(h)).toEqual([4, 4, 4, 4]);
    expect(h.calls('menu')).toEqual([[{ x: at(4, 4).clientX, y: at(4, 4).clientY, target: 'cells' }]]);
  });

  it('keeps a selection it is inside, and names the header', () => {
    const h = mount();
    h.controls.set({ selection: selectRange([], { row: 2, col: 1 }, { row: 5, col: 3 }) });
    fireEvent.contextMenu(h.canvas, at(3, 2));
    expect(area(h)).toEqual([2, 1, 5, 3]);
    const targets = [{ clientX: 190, clientY: 10 }, { clientX: 10, clientY: 54 }, { clientX: 10, clientY: 10 }];
    for (const point of targets) fireEvent.contextMenu(h.canvas, point);
    expect(h.calls('menu').map(([menu]) => (menu as { target: string }).target)).toEqual(['cells', 'col', 'row', 'corner']);
  });

  it('opens at the active cell from the keyboard', () => {
    const h = mount();
    expect(key(h.textarea, 'F10', { shiftKey: true })).toBe(false);
    key(h.textarea, 'ContextMenu');
    const menu = { x: 140, y: 64, target: 'cells' };
    expect(h.calls('menu')).toEqual([[menu], [menu]]);
  });

  const finger = { pointerType: 'touch', pointerId: 7, button: 0 };

  it('ignores the browser event of the keyboard, which the key already answered', () => {
    const h = mount();
    expect(fireEvent.contextMenu(h.textarea)).toBe(false);
    expect(h.calls('menu')).toHaveLength(0);
  });

  it('opens on a long press', async () => {
    const h = mount();
    fireEvent.pointerDown(h.canvas, { ...finger, ...at(4, 4) });
    await wait(600);
    fireEvent.contextMenu(h.canvas, at(4, 4));
    fireEvent.pointerUp(h.canvas, { ...finger, ...at(4, 4) });
    expect(h.calls('menu')).toHaveLength(1);
    expect(area(h)).toEqual([4, 4, 4, 4]);
  });

  it('neither selects nor opens on a touch drag, and selects on a tap', async () => {
    const h = mount();
    fireEvent.pointerDown(h.canvas, { ...finger, ...at(4, 4) });
    fireEvent.pointerMove(h.canvas, { ...finger, clientX: 390, clientY: 40 });
    fireEvent.pointerCancel(h.canvas, finger);
    await wait(600);
    expect(h.log).toEqual([]);
    click(h.canvas, at(4, 4), { pointerType: 'touch' });
    expect(area(h)).toEqual([4, 4, 4, 4]);
    // No keyboard for a tap; a second one edits and asks for it.
    expect(h.textarea.inputMode).toBe('none');
    click(h.canvas, at(4, 4), { pointerType: 'touch' });
    expect(h.calls('start')).toEqual([[{ row: 4, col: 4 }, null]]);
    expect(h.textarea.inputMode).toBe('text');
  });
});

describe('peers', () => {
  const peer = { id: 'p', name: 'Ana', tone: 0, active: { row: 3, col: 1 }, area: { top: 3, left: 1, bottom: 3, right: 1 } };
  const names = (h: Harness) => {
    h.drawn.calls.length = 0;
    h.controls.emit('cells');
    paintNow();
    return h.drawn.calls.filter((c) => c.name === 'fillText' && c.args[0] === 'Ana').length;
  };

  it('show their name for a moment after a move and on hover', async () => {
    const h = mount({ props: { peers: [peer] } });
    expect(names(h)).toBe(1);
    await wait(2100);
    expect(names(h)).toBe(0);
    fireEvent.pointerMove(h.canvas, { ...at(3, 1), pointerId: 1 });
    expect(names(h)).toBe(1);
    fireEvent.pointerMove(h.canvas, { ...at(5, 1), pointerId: 1 });
    expect(names(h)).toBe(0);
    fireEvent.pointerMove(h.canvas, { ...at(3, 1), pointerId: 1 });
    fireEvent.pointerLeave(h.canvas, { pointerId: 1 });
    expect(names(h)).toBe(0);
    h.controls.set({ peers: [{ ...peer, active: { row: 4, col: 1 }, area: { top: 4, left: 1, bottom: 4, right: 1 } }] });
    expect(names(h)).toBe(1);
  }, 8000);
});

describe('name tags', () => {
  it('are painted away when their moment is over, also in strict mode', async () => {
    const peer = { id: 'p', name: 'Ana', tone: 0, active: { row: 3, col: 1 }, area: { top: 3, left: 1, bottom: 3, right: 1 } };
    const h = mount({ props: { peers: [peer] }, strict: true });
    await wait(300);
    paintNow();
    h.drawn.calls.length = 0;
    await wait(1900);
    expect(paintNow()).toBe(1);
    expect(h.drawn.calls.some((c) => c.name === 'fillText' && c.args[0] === 'Ana')).toBe(false);
  }, 8000);
});

describe('headers', () => {
  it('select rows for a resize of them', () => {
    const h = mount();
    h.controls.set({ selection: selectRows(model(), 2, 4) });
    drag(h.canvas, { clientX: 10, clientY: 24 + 60 }, { clientX: 10, clientY: 24 + 70 });
    expect(h.calls('resize')).toEqual([['row', 2, 4, 30]]);
  });
});
