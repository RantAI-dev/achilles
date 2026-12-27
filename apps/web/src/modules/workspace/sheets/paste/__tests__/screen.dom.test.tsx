// The clipboard in the editor: its menu, values only, editing, reading only and where the view goes.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PHONE_QUERY } from '../../../../../lib/phone';
import { at, useGridSize, type Mounted } from '../../screen/__tests__/support/mount';
import { openMenu, surface } from '../../screen/__tests__/support/others';
import { OWN_TYPE } from '../../clipboard/clipboard';
import { callout, copy, cut, data, filled, notices, open, paste, select, sheetOf, type Fill } from './support';

useGridSize(beforeAll, afterAll);

const table: Fill = (model, sheet) => {
  model.actions.setCells(sheet, [[1, 1, 1234.5], [1, 2, '007']]);
  model.actions.setStyle(sheet, { top: 1, left: 1, bottom: 1, right: 1 }, { bold: true, numFmt: '#,##0.00' });
  model.actions.merge(sheet, { top: 2, left: 1, bottom: 2, right: 2 });
};

const boldAt = (view: Mounted, row: number, col: number) => sheetOf(view, (model, sheet) => model.view(sheet).styleAt(row, col)?.bold);

/** The system's clipboard and the browser's copy command, as a test gives them. */
const restore: (() => void)[] = [];
function stub(target: object, name: string, value: unknown): void {
  const before = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, { configurable: true, value });
  restore.push(() => (before ? Object.defineProperty(target, name, before) : Reflect.deleteProperty(target, name)));
}
afterEach(() => restore.splice(0).reverse().forEach((undo) => undo()));

/** What a browser gives a page that reads the clipboard without a key press: our own type is not there. */
function systemHolds(clip: DataTransfer | null): void {
  const read = async () => {
    if (!clip) throw new Error('denied');
    const types = ['text/html', 'text/plain'];
    return [{ types, getType: async (type: string) => new Blob([clip.getData(type)], { type }) }];
  };
  stub(navigator, 'clipboard', { read });
}

/** `execCommand('copy')` fires the event on what has the focus. */
function browserCopies(clip: DataTransfer): void {
  stub(document, 'execCommand', (command: 'copy' | 'cut') => {
    fireEvent[command](document.activeElement as Element, { clipboardData: clip });
    return true;
  });
}

async function choose(view: Mounted, name: RegExp): Promise<void> {
  openMenu(view, at(Number(view.nameBox().value.slice(1)), 1));
  await userEvent.click(await view.findByRole('menuitem', { name }));
  await view.settle(180);
}

describe('after a paste', () => {
  test('the pasted area is selected', async () => {
    const view = await open(filled(table));
    select(view, 1, 1, 1, 2);
    const clip = copy(view);
    select(view, 4, 2);
    await paste(view, clip);
    expect(view.nameBox().value).toBe('B4:C4');
  });

  test('the pasted area is brought into view', async () => {
    const view = await open(filled(table));
    select(view, 1, 1, 1, 2);
    const clip = copy(view);
    select(view, 1, 3);
    const scroller = surface(view).closest('[data-grid-scroller]') as HTMLElement;
    scroller.scrollTop = 4_000;
    fireEvent.scroll(scroller);
    await view.settle(180);
    await paste(view, clip, 180);
    expect(scroller.scrollTop).toBe(0);
  });
});

describe('values only', () => {
  const pressValues = (view: Mounted) => view.key('V', { ctrlKey: true, shiftKey: true });

  test('Ctrl+Shift+V writes the values without styles and merges', async () => {
    const view = await open(filled(table));
    select(view, 1, 1, 2, 2);
    const clip = copy(view);
    select(view, 4, 1);
    pressValues(view);
    await paste(view, clip);
    expect([view.stored(4, 1), view.stored(4, 2)]).toEqual([1234.5, '007']);
    expect(boldAt(view, 4, 1)).toBeUndefined();
    expect(sheetOf(view, (model, sheet) => model.view(sheet).merges)).toEqual([{ top: 2, left: 1, bottom: 2, right: 2 }]);
    expect(notices(view)).toEqual([]);
    // The next paste is a whole one again.
    select(view, 6, 1);
    await paste(view, clip);
    expect(boldAt(view, 6, 1)).toBe(true);
  });

  test('writes the result of a formula', async () => {
    const view = await open(filled(table));
    select(view, 1, 3);
    view.type('=A1*2');
    view.key('Enter');
    await view.settle(180);
    select(view, 1, 3);
    const clip = copy(view);
    select(view, 4, 1);
    pressValues(view);
    await paste(view, clip);
    expect(view.stored(4, 1)).toBe(2469);
  });

  test('writes a text of plain text that starts with = as a text', async () => {
    const view = await open(filled());
    select(view, 1, 1);
    pressValues(view);
    await paste(view, data({ 'text/plain': '=1+1' }));
    expect(view.stored(1, 1)).toBe("'=1+1");
  });

  test('reads the clipboard itself where the keys bring no paste', async () => {
    const view = await open(filled(table));
    systemHolds(data({ 'text/plain': 'read' }));
    select(view, 3, 3);
    pressValues(view);
    await view.settle(250);
    expect(view.stored(3, 3)).toBe('read');
  });

  test('leaves a cut where it is', async () => {
    const view = await open(filled(table));
    select(view, 1, 1);
    const clip = cut(view);
    select(view, 4, 1);
    pressValues(view);
    await paste(view, clip);
    expect([view.stored(1, 1), view.stored(4, 1)]).toEqual([1234.5, 1234.5]);
    expect(view.container.querySelector('[data-cut-outline]') !== null).toBe(true);
  });
});

describe('the cell menu', () => {
  test('cuts, copies and pastes', async () => {
    const view = await open(filled(table));
    const clip = data();
    browserCopies(clip);
    systemHolds(clip);
    select(view, 1, 1);
    await choose(view, /^Copy/);
    expect(clip.getData(OWN_TYPE)).not.toBe('');
    select(view, 4, 1);
    await choose(view, /^Paste(?! values)/);
    // The read gave no type of ours, and still the copy is known.
    expect([view.stored(4, 1), boldAt(view, 4, 1)]).toEqual([1234.5, true]);

    select(view, 4, 1);
    await choose(view, /^Cut/);
    select(view, 6, 1);
    await choose(view, /^Paste(?! values)/);
    expect([view.stored(4, 1), view.stored(6, 1)]).toEqual([undefined, 1234.5]);

    select(view, 8, 1);
    await choose(view, /^Paste values only/);
    // A cut pastes once, and values only is a copy of what was cut.
    expect([view.stored(8, 1), boldAt(view, 8, 1)]).toEqual([1234.5, undefined]);
  });

  test.each([
    [/^Cut/, 'Use Ctrl+X to cut.'],
    [/^Copy/, 'Use Ctrl+C to copy.'],
    [/^Paste(?! values)/, 'Use Ctrl+V to paste.'],
    [/^Paste values only/, 'Use Ctrl+Shift+V to paste values only.'],
  ])('says the keys where the browser gives no clipboard: %s', async (name, said) => {
    const view = await open(filled(table));
    stub(document, 'execCommand', () => false);
    systemHolds(null);
    select(view, 1, 1);
    await choose(view, name);
    expect(callout(view)).toBe(said);
  });
});

describe('while a cell is edited', () => {
  test.each(['copy', 'cut', 'paste'] as const)('%s stays with the text field', async (kind) => {
    const view = await open(filled(table));
    select(view, 3, 1);
    view.type('typed');
    const clip = data({ 'text/plain': 'pasted' });
    expect(fireEvent[kind](view.input(), { clipboardData: clip })).toBe(true);
    expect(fireEvent[kind](view.bar(), { clipboardData: clip })).toBe(true);
    await view.settle();
    expect(clip.types).toEqual(['text/plain']);
    expect(view.input().value).toBe('typed');
    expect(view.stored(3, 1)).toBeUndefined();
  });
});

describe('reading only', () => {
  async function reading() {
    const view = await open(filled(table));
    await act(() => void view.h.room.setRole('ada', 'viewer'));
    await view.settle();
    select(view, 1, 1);
    return view;
  }

  test('copy works', async () => {
    const view = await reading();
    expect(copy(view).getData('text/plain')).toBe(view.cell(1, 1));
  });

  test.each([
    ['cut', 'You can only read this sheet, so nothing can be cut.'],
    ['paste', 'You can only read this sheet, so nothing can be pasted.'],
  ] as const)('%s does nothing and says why', async (kind, said) => {
    const view = await reading();
    const before = view.h.room.snapshot();
    const clip = data({ 'text/plain': 'x' });
    fireEvent[kind](view.input(), { clipboardData: clip });
    await view.settle();
    expect(callout(view)).toBe(said);
    expect(view.h.room.snapshot()).toEqual(before);
    expect(view.container.querySelector('[data-cut-outline]') === null).toBe(true);
  });

  test('on a phone says why too', async () => {
    stub(window, 'matchMedia', (query: string) => ({
      matches: query === PHONE_QUERY,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const view = await open(filled(table));
    await paste(view, data({ 'text/plain': 'x' }));
    expect(callout(view)).toBe('You can only read this sheet, so nothing can be pasted.');
  });
});
