// Tables in the open document: inserting, the menu at the table, the keys and the limits.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast } from 'sonner';
import * as Y from 'yjs';
import type { PmNode } from '../../../../../lib/docCodec';
import { fragmentOf, pmLines } from '../../../../../lib/docSync/__tests__/support/docs';
import { ALEX_ID, resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import { TABLE_TOO_LARGE } from '../limits';
import { tablesPart } from '../tables';
import { blocks, editorOf, endOfBlock, opened, place, textBox, unchanged, violations, written } from './support';

const width = window.innerWidth;
const setWidth = (value: number) =>
  (window as unknown as { happyDOM: { setViewport(size: { width: number }): void } }).happyDOM.setViewport({
    width: value,
  });

beforeEach(() => void toast.dismiss());
afterEach(() => {
  setWidth(width);
  resetDemo();
});

const toolbar = () => screen.getByRole('toolbar', { name: 'Text formatting' });
const insertButton = () => within(toolbar()).getByRole('button', { name: 'Table' });
const options = () => screen.queryByRole('button', { name: 'Table options' });
const tables = () => blocks().filter((node) => node.type === 'table');
const cells = (table: PmNode = tables()[0]) => (table.content ?? []).map((row) => pmLines(row.content ?? []));
const types = (table: PmNode = tables()[0]) => (table.content ?? []).map((row) => row.content!.map((cell) => cell.type));
/** The text of the cell the caret is in, and its row and column. */
const at = () => {
  const { $from } = editorOf().state.selection;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    if ($from.node(depth).type.spec.tableRole === 'row') return [$from.index(depth - 1), $from.index(depth)];
  }
  return null;
};
/** False when the key was taken from the browser. */
const key = (name: string, more: KeyboardEventInit = {}, target: Element = textBox()) => {
  let browserKeeps = true;
  act(() => void (browserKeeps = fireEvent.keyDown(target, { key: name, ...more })));
  return browserKeeps;
};
const type = (value: string) => act(() => void editorOf().commands.insertContent(value));

async function withTable() {
  const doc = await opened();
  place(endOfBlock(editorOf(), 0));
  act(() => void fireEvent.click(insertButton()));
  return doc;
}

const cellNode = (text: string, attrs?: Record<string, unknown>): PmNode => ({
  type: 'tableCell',
  ...(attrs ? { attrs } : {}),
  content: [{ type: 'paragraph', ...(text ? { content: [{ type: 'text', text }] } : {}) }],
});

/** A table of `rows` by `cols` in place of the whole document. */
async function sized(rows: number, cols: number) {
  const doc = await opened();
  const row = { type: 'tableRow', content: Array.from({ length: cols }, () => cellNode('x')) };
  const table = { type: 'table', content: Array.from({ length: rows }, () => row) };
  act(() => void editorOf().commands.insertContentAt({ from: 0, to: editorOf().state.doc.content.size }, table));
  await doc.settle();
  return doc;
}

/** The cell `[row, column]` of the first table. */
function caretIn(row: number, column: number) {
  let table = 0;
  editorOf().state.doc.descendants((node, pos) => {
    if (node.type.name === 'table' && table === 0) table = pos + 1;
  });
  const node = editorOf().state.doc.nodeAt(table - 1)!;
  let pos = table;
  for (let r = 0; r < row; r += 1) pos += node.child(r).nodeSize;
  pos += 1;
  for (let c = 0; c < column; c += 1) pos += node.child(row).child(c).nodeSize;
  place(pos + 2);
}

async function pick(name: string | RegExp) {
  await userEvent.click(options()!);
  await userEvent.click(await screen.findByRole('menuitem', { name }));
  await waitFor(() => expect(screen.queryByRole('menu') === null).toBe(true));
}

describe('inserting a table', () => {
  it('puts three by three with a header row, the caret in the first cell', async () => {
    const doc = await withTable();
    expect(types()).toEqual([
      ['tableHeader', 'tableHeader', 'tableHeader'],
      ['tableCell', 'tableCell', 'tableCell'],
      ['tableCell', 'tableCell', 'tableCell'],
    ]);
    expect(blocks().map((node) => node.type)).toEqual(['paragraph', 'table', 'paragraph']);
    expect(at()).toEqual([0, 0]);
    expect(await violations()).toEqual([]);
    await doc.settle();
    act(() => void editorOf().commands.undo());
    expect(tables()).toHaveLength(0);
  }, 20000);

  it('has a slash item that does the same', async () => {
    await opened();
    place(1);
    const item = tablesPart.slashItems!.find((slash) => slash.label === 'Table')!;
    expect(item.group).toBe('insert');
    act(() => item.run(editorOf()));
    expect(cells()).toHaveLength(3);
    expect(at()).toEqual([0, 0]);
  }, 20000);
});

describe('the keys in a table', () => {
  it('goes from cell to cell with Tab, adds a row at the end, and leaves after Escape', async () => {
    await withTable();
    type('Name');
    expect(key('Tab')).toBe(false);
    expect(at()).toEqual([0, 1]);
    type('Role');
    key('Tab', { shiftKey: true });
    expect(at()).toEqual([0, 0]);
    for (let i = 0; i < 8; i += 1) key('Tab');
    expect(at()).toEqual([2, 2]);
    expect(cells()).toHaveLength(3);
    expect(key('Tab')).toBe(false);
    expect(cells()).toHaveLength(4);
    expect(at()).toEqual([3, 0]);
    expect(await violations()).toEqual([]);

    key('Escape');
    expect(key('Tab')).toBe(true);
    expect(at()).toEqual([3, 0]);
  }, 20000);

  it('leaves the text with Tab outside a table, as before', async () => {
    await withTable();
    place(1);
    const before = written();
    expect(key('Tab')).toBe(true);
    expect(unchanged(before)).toBe(true);
  }, 20000);
});

describe('the menu at the table', () => {
  it('is there only with the caret in a table', async () => {
    await withTable();
    await waitFor(() => expect(options()).toBeTruthy());
    place(1);
    await waitFor(() => expect(options() === null).toBe(true));
  }, 20000);

  it('adds and deletes rows and columns, and the table', async () => {
    await withTable();
    for (const [row, column, value] of [[0, 0, 'a'], [1, 1, 'b'], [2, 2, 'c']] as const) {
      caretIn(row, column);
      type(value);
    }
    caretIn(1, 1);
    await pick('Insert row above');
    await pick('Insert row below');
    expect(cells()).toHaveLength(5);
    expect(cells()[2]).toEqual(['', 'b', '']);
    await pick('Insert column left');
    await pick('Insert column right');
    expect(cells()[2]).toEqual(['', '', 'b', '', '']);
    await pick('Delete row');
    expect(cells()).toHaveLength(4);
    await pick('Delete column');
    expect(cells()[0]).toHaveLength(4);
    expect(await violations()).toEqual([]);
    await pick('Delete table');
    expect(tables()).toHaveLength(0);
    expect(await violations()).toEqual([]);
    await waitFor(() => expect(document.activeElement === textBox()).toBe(true));
  }, 30000);

  it('turns the header row off and on, and aligns a cell', async () => {
    await withTable();
    caretIn(1, 0);
    await pick('Header row');
    expect(types()[0]).toEqual(['tableCell', 'tableCell', 'tableCell']);
    await pick('Header row');
    expect(types()[0]).toEqual(['tableHeader', 'tableHeader', 'tableHeader']);
    for (const [name, align] of [['Align right', 'right'], ['Align center', 'center'], ['Align left', 'left']]) {
      await pick(name);
      expect(tables()[0].content![1].content![0].attrs!.align).toBe(align);
    }
    expect(await violations()).toEqual([]);
  }, 30000);

  it('merges the selected cells and splits them again', async () => {
    await withTable();
    let table = 0;
    editorOf().state.doc.descendants((node, pos) => void (node.type.name === 'table' && (table = pos)));
    const first = table + 2;
    const second = first + editorOf().state.doc.nodeAt(first)!.nodeSize;
    // happy-dom reads a text selection back into a focused editor, which no browser does.
    act(() => textBox().blur());
    act(() => void editorOf().commands.setCellSelection({ anchorCell: first, headCell: second }));
    await pick('Merge cells');
    expect(tables()[0].content![0].content![0].attrs!.colspan).toBe(2);
    expect(await violations()).toEqual([]);
    // The same artefact as above: the focus coming back lost the place.
    caretIn(0, 0);
    await pick('Split cell');
    expect(cells()[0]).toHaveLength(3);
    expect(await violations()).toEqual([]);
  }, 30000);

  it('opens by keyboard, with a name for every entry', async () => {
    await withTable();
    await waitFor(() => expect(options()).toBeTruthy());
    expect(key('F10', { shiftKey: true })).toBe(false);
    const menu = await screen.findByRole('menu');
    expect(within(menu).getAllByRole('menuitem').map((item) => item.getAttribute('aria-label'))).toEqual([
      'Insert row above',
      'Insert row below',
      'Insert column left',
      'Insert column right',
      'Delete row',
      'Delete column',
      'Delete table',
      'Header row',
      'Merge cells',
      'Split cell',
      'Align left',
      'Align center',
      'Align right',
    ]);
    await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
  }, 20000);

  it('is a button that opens a sheet on a phone', async () => {
    setWidth(390);
    await withTable();
    await waitFor(() => expect(options()).toBeTruthy());
    await userEvent.click(options()!);
    const sheet = await screen.findByRole('dialog', { name: 'Table options' });
    await userEvent.click(within(sheet).getByRole('button', { name: 'Insert row below' }));
    expect(cells()).toHaveLength(4);
    await waitFor(() => expect(screen.queryByRole('dialog') === null).toBe(true));
  }, 20000);

  it('is not there for a person who may not edit', async () => {
    const doc = await withTable();
    await waitFor(() => expect(options()).toBeTruthy());
    act(() => doc.h.room.setRole(ALEX_ID, 'viewer'));
    await doc.advance(60_000);
    await waitFor(() => expect(options() === null).toBe(true));
    const before = written();
    expect(key('Tab')).toBe(true);
    expect(unchanged(before)).toBe(true);
  }, 20000);
});

describe('the limits of a table', () => {
  it('does not add a row past 500, and says why', async () => {
    await sized(499, 1);
    caretIn(498, 0);
    key('Tab');
    expect(tables()[0].content).toHaveLength(500);
    expect(await violations()).toEqual([]);

    const before = written();
    caretIn(499, 0);
    key('Tab');
    expect(await screen.findByText(TABLE_TOO_LARGE)).toBeTruthy();
    await userEvent.click(options()!);
    for (const name of ['Insert row above', 'Insert row below']) {
      const item = await screen.findByRole('menuitem', { name });
      expect(item.getAttribute('aria-disabled')).toBe('true');
      expect(item.textContent).toContain('500 rows at most');
      await userEvent.click(item);
    }
    expect(screen.getByRole('menuitem', { name: 'Insert column right' }).getAttribute('aria-disabled')).toBeNull();
    expect(unchanged(before)).toBe(true);
  }, 60000);

  it('does not add a column past 50', async () => {
    await sized(1, 49);
    caretIn(0, 0);
    await pick('Insert column right');
    expect(tables()[0].content![0].content).toHaveLength(50);
    const before = written();
    await userEvent.click(options()!);
    for (const name of ['Insert column left', 'Insert column right']) {
      const item = await screen.findByRole('menuitem', { name });
      expect(item.getAttribute('aria-disabled')).toBe('true');
      expect(item.textContent).toContain('50 columns at most');
      await userEvent.click(item);
    }
    expect(unchanged(before)).toBe(true);
    expect(await violations()).toEqual([]);
  }, 60000);
});

describe('the look of a table', () => {
  it('scrolls a wide one inside its own box, with no column to drag', async () => {
    await sized(2, 12);
    const wrapper = textBox().querySelector('.tableWrapper')!;
    for (const name of ['overflow-x-auto', 'max-w-full']) expect(wrapper.classList.contains(name)).toBe(true);
    expect(textBox().querySelector('.column-resize-handle') === null).toBe(true);
    expect(editorOf().state.plugins.some((plugin) => (plugin as unknown as { key: string }).key.startsWith('tableColumnResizing'))).toBe(false);
  }, 20000);
});

function uneven(): Y.XmlElement {
  const element = (name: string, children: Y.XmlElement[] = []) => {
    const made = new Y.XmlElement(name);
    made.insert(0, children);
    return made;
  };
  const cell = (value: string) => {
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText(value)]);
    return element('tableCell', [paragraph]);
  };
  return element('table', [element('tableRow', [cell('a'), cell('b')]), element('tableRow', [cell('c')])]);
}

describe('an uneven table that arrives', () => {
  it.each(['editor', 'viewer'] as const)('is not repaired in the document of a %s', async (role) => {
    const doc = await opened({
      before: (h) => {
        h.room.doc.transact(() => fragmentOf(h.room.doc).push([uneven()]));
        h.room.setRole(ALEX_ID, role);
      },
    });
    expect(textBox().querySelectorAll('td')).toHaveLength(3);
    expect(editorOf().isEditable).toBe(role === 'editor');
    const before = written();
    const theirs = () => fragmentOf(doc.h.room.doc).toString();
    const stored = theirs();
    act(() => void editorOf().commands.setTextSelection(editorOf().state.doc.content.size - 4));
    act(() => void editorOf().commands.setTextSelection(1));
    act(() => void editorOf().commands.selectAll());
    await doc.advance(5_000);
    expect(unchanged(before)).toBe(true);
    expect(theirs()).toBe(stored);
  }, 20000);
});
