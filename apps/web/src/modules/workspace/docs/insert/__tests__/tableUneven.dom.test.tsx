// A table that arrives uneven stays as its author left it until a command here works on it, and no
// command throws on one or leaves an even table uneven.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen } from '@testing-library/react';
import { CellSelection, TableMap } from '@tiptap/pm/tables';
import type { Editor } from '@tiptap/core';
import * as Y from 'yjs';
import { fragmentOf } from '../../../../../lib/docSync/__tests__/support/docs';
import { resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import { createDocEditor } from '../../editor/docEditor';
import type { DocPart } from '../../editor/parts';
import { pastePart } from '../paste';
import { runChecked, TABLE_ACTIONS } from '../tableActions';
import { tablesPart } from '../tables';
import { editorOf, opened, place, textBox, violations } from './support';

afterEach(() => resetDemo());

interface CellSpec {
  text: string;
  colspan?: number;
  rowspan?: number;
  colwidth?: number[];
}
type Spec = CellSpec[][];

const c = (text: string, colspan = 1, rowspan = 1, colwidth?: number[]): CellSpec => ({ text, colspan, rowspan, colwidth });

const EVEN: Record<string, Spec> = {
  plain: [[c('a'), c('b'), c('c')], [c('d'), c('e'), c('f')], [c('g'), c('h'), c('i')]],
  merged: [[c('a', 2), c('b')], [c('d', 1, 2), c('e'), c('f')], [c('g'), c('h')]],
  spanned: [[c('a', 1, 3), c('b', 2)], [c('c'), c('d')], [c('e', 2)]],
  widths: [[c('a', 1, 1, [100]), c('b')], [c('c', 1, 1, [100]), c('d')]],
};

const UNEVEN: Record<string, Spec> = {
  short: [[c('a'), c('b')], [c('c')]],
  'short at the top': [[c('a')], [c('b'), c('c')]],
  collision: [[c('a'), c('b', 1, 2), c('d')], [c('c', 3)]],
  overlong: [[c('a', 1, 3), c('b')], [c('c')]],
};

function yTable(spec: Spec): Y.XmlElement {
  const element = (name: string, children: (Y.XmlElement | Y.XmlText)[]) => {
    const made = new Y.XmlElement(name);
    made.insert(0, children);
    return made;
  };
  return element(
    'table',
    spec.map((row) =>
      element(
        'tableRow',
        row.map((cell) => {
          const made = element('tableCell', [element('paragraph', [new Y.XmlText(cell.text)])]);
          const attrs = made as unknown as Y.XmlElement<Record<string, unknown>>;
          if (cell.colspan !== 1) attrs.setAttribute('colspan', cell.colspan);
          if (cell.rowspan !== 1) attrs.setAttribute('rowspan', cell.rowspan);
          if (cell.colwidth) attrs.setAttribute('colwidth', cell.colwidth);
          return made;
        }),
      ),
    ),
  );
}

const extensionsOf = (part: DocPart) => part.extensions!(undefined as never, undefined as never);

function bare(spec: Spec): Editor {
  const doc = new Y.Doc();
  doc.getXmlFragment('default').insert(0, [yTable(spec)]);
  const extensions = [...extensionsOf(tablesPart), ...extensionsOf(pastePart)];
  return createDocEditor({ doc, editable: true, extensions });
}

function cellsOf(editor: Editor): number[] {
  const found: number[] = [];
  editor.state.doc.descendants((node, pos) => void (node.type.spec.tableRole === 'cell' && found.push(pos)));
  return found;
}

function uneven(editor: Editor): string[] {
  const found: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.spec.tableRole === 'table') found.push(...(TableMap.get(node).problems ?? []).map((p) => p.type));
  });
  return found;
}

const caret = (editor: Editor, cell: number) => editor.commands.setTextSelection(cell + 2);

/** Each way to change a table: the menu from every cell and every pair, Tab at the end, a paste. */
function ways(editor: Editor): [name: string, run: () => boolean][] {
  const cells = cellsOf(editor);
  const found: [string, () => boolean][] = [];
  for (const [i, cell] of cells.entries()) {
    for (const action of TABLE_ACTIONS) {
      found.push([`${action.label} at cell ${i}`, () => (caret(editor, cell), runChecked(editor, action.command))]);
    }
    found.push([
      `paste of cells at cell ${i}`,
      () => {
        caret(editor, cell);
        const html = '<table><tr><td>1</td><td>2</td></tr><tr><td>3</td><td>4</td></tr></table>';
        const clipboardData = { getData: (type: string) => (type === 'text/html' ? html : '1'), files: [], types: [] };
        fireEvent.paste(editor.view.dom, { clipboardData });
        return true;
      },
    ]);
  }
  for (const [i, anchor] of cells.entries()) {
    for (const [j, head] of cells.entries()) {
      if (j <= i) continue;
      for (const action of TABLE_ACTIONS) {
        found.push([
          `${action.label} from cell ${i} to ${j}`,
          () => {
            try {
              editor.view.dispatch(editor.state.tr.setSelection(CellSelection.create(editor.state.doc, anchor, head)));
            } catch {
              // The library cannot select these two in this table: nothing of ours runs.
              return false;
            }
            return runChecked(editor, action.command);
          },
        ]);
      }
    }
  }
  found.push([
    'Tab in the last cell',
    () => (caret(editor, cells[cells.length - 1]), !fireEvent.keyDown(editor.view.dom, { key: 'Tab' })),
  ]);
  return found;
}

/** Runs each way on a table of its own; what threw, and what left a table uneven or a document wrong. */
async function tried(spec: Spec) {
  const probe = bare(spec);
  const count = ways(probe).length;
  probe.destroy();
  const threw: string[] = [];
  const broken: string[] = [];
  let ran = 0;
  // An error inside an event handler is reported to the window, not thrown to the caller.
  let reported = '';
  const report = (event: Event) => void (reported = (event as ErrorEvent).message);
  window.addEventListener('error', report);
  for (let i = 0; i < count; i += 1) {
    const editor = bare(spec);
    const [name, run] = ways(editor)[i];
    const before = editor.state.doc;
    reported = '';
    try {
      run();
    } catch (error) {
      reported = String(error);
    }
    if (reported) threw.push(`${name}: ${reported}`);
    else if (!editor.state.doc.eq(before)) {
      ran += 1;
      const problems = [...uneven(editor), ...(await violations(editor)).map((v) => JSON.stringify(v))];
      if (problems.length > 0) broken.push(`${name}: ${problems.join(', ')}`);
    }
    editor.destroy();
  }
  window.removeEventListener('error', report);
  return { threw, broken, ran };
}

describe('a command in an even table', () => {
  it.each(Object.keys(EVEN))('leaves the table whole: %s', async (name) => {
    const { threw, broken, ran } = await tried(EVEN[name]);
    expect(threw).toEqual([]);
    expect(broken).toEqual([]);
    expect(ran).toBeGreaterThan(20);
  }, 60000);
});

describe('a command in an uneven table', () => {
  it.each(Object.keys(UNEVEN))('does not throw: %s', async (name) => {
    const { threw, ran } = await tried(UNEVEN[name]);
    expect(threw).toEqual([]);
    expect(ran).toBeGreaterThan(5);
  }, 60000);
});

// Why nothing here may run a table command of the library as it is.
it('the header row of the library throws on an uneven table, and that of the menu does not', () => {
  const editor = bare(UNEVEN['short at the top']);
  caret(editor, cellsOf(editor)[0]);
  expect(() => editor.commands.toggleHeaderRow()).toThrow('Invalid content for node type tableHeader');
  expect(runChecked(editor, TABLE_ACTIONS.find((action) => action.label === 'Header row')!.command)).toBe(true);
  expect(uneven(editor)).toEqual([]);
  editor.destroy();
});

it("the library's own Tab changes no table: with it, a row could be written into a row", () => {
  const editor = bare(UNEVEN.short);
  caret(editor, cellsOf(editor)[2]);
  const before = editor.getJSON();
  editor.commands.keyboardShortcut('Tab');
  expect(editor.getJSON()).toEqual(before);
  editor.destroy();
});

describe('an uneven table from another person', () => {
  async function arrived(spec: Spec) {
    const doc = await opened({ before: (h) => h.room.doc.transact(() => fragmentOf(h.room.doc).push([yTable(spec)])) });
    const stored = () => fragmentOf(doc.h.room.doc).toString();
    return { doc, stored };
  }

  it.each(Object.keys(UNEVEN))('is changed only by the typed letters: %s', async (name) => {
    const { doc, stored } = await arrived(UNEVEN[name]);
    const before = stored();
    const cell = cellsOf(editorOf()).at(-1)!;
    const text = editorOf().state.doc.nodeAt(cell)!.textContent;
    place(cell + 2 + text.length);
    act(() => editorOf().view.dispatch(editorOf().state.tr.insertText('!')));
    await doc.advance(5_000);
    expect(stored()).toBe(before.replace(`>${text}<`, `>${text}!<`));
  }, 20000);

  it.each(Object.keys(UNEVEN))('has its menu with the caret in any cell: %s', async (name) => {
    const { doc, stored } = await arrived(UNEVEN[name]);
    const before = stored();
    for (const cell of cellsOf(editorOf())) {
      place(cell + 2);
      expect(screen.queryByRole('button', { name: 'Table options' }) === null).toBe(false);
      expect(textBox() === null).toBe(false);
    }
    await doc.advance(5_000);
    expect(stored()).toBe(before);
  }, 20000);
});
