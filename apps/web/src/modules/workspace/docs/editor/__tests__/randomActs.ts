// What a person does at random in an editor, for the runs of two editors with crossing changes.
import type { Editor } from '@tiptap/core';
import type { Random } from '../../../../../lib/docSync/__tests__/support/randomEdits';
import { pasteText, type } from './helpers';

export const pick = <T>(random: Random, from: readonly T[]): T => from[random(from.length)];

/** A position inside a textblock, the only place a person can put a caret. */
function place(random: Random, editor: Editor): number {
  const blocks: [number, number][] = [];
  editor.state.doc.descendants((node, pos) => {
    if (node.isTextblock) blocks.push([pos + 1, node.content.size]);
  });
  if (blocks.length === 0) return 0;
  const [from, size] = pick(random, blocks);
  return from + random(size + 1);
}

function select(random: Random, editor: Editor, wide: boolean): void {
  const from = place(random, editor);
  const to = wide ? Math.min(from + random(14), editor.state.doc.content.size) : from;
  if (from > 0) editor.commands.setTextSelection({ from, to });
}

type Act = (random: Random, editor: Editor) => void;

/** A caret or a selection first, then the thing done there. */
const at =
  (wide: boolean, act: Act): Act =>
  (random, editor) => {
    select(random, editor, wide);
    act(random, editor);
  };

/** The random actions of one person; `typed` and `pasted` give the text they write. */
export const acts = (typed: (random: Random) => string, pasted: (random: Random) => string): Act[] => [
  at(false, (r, e) => type(e, typed(r))),
  at(false, (r, e) => type(e, typed(r))),
  at(false, (r, e) => type(e, typed(r))),
  at(true, (_r, e) => e.commands.deleteSelection()),
  at(false, (r, e) => e.commands.keyboardShortcut(pick(r, ['Enter', 'Backspace', 'Delete', 'Shift-Enter']))),
  at(false, (r, e) => e.commands.keyboardShortcut(pick(r, ['Enter', 'Backspace']))),
  at(false, (r, e) => e.commands.keyboardShortcut(pick(r, ['Tab', 'Shift-Tab']))),
  at(false, (r, e) => e.commands[pick(r, ['joinBackward', 'joinForward', 'splitBlock'] as const)]()),
  at(true, (r, e) =>
    e.commands[pick(r, ['toggleBulletList', 'toggleOrderedList', 'toggleTaskList', 'toggleBlockquote'] as const)](),
  ),
  at(false, (r, e) => e.commands.toggleHeading({ level: pick(r, [1, 2, 3] as const) })),
  at(false, (_r, e) => e.commands.toggleCodeBlock()),
  at(true, (r, e) =>
    e.commands[pick(r, ['toggleBold', 'toggleItalic', 'toggleStrike', 'toggleUnderline', 'toggleCode'] as const)](),
  ),
  at(true, (r, e) => e.commands.setLink({ href: pick(r, ['https://example.com', '/a', 'ftp://x']) })),
  at(true, (_r, e) => e.commands.unsetLink()),
  at(false, (r, e) => pasteText(e, pasted(r))),
  at(false, (_r, e) => e.commands.insertTable({ rows: 2, cols: 2 })),
  at(false, (r, e) =>
    e.commands[
      pick(r, [
        'addRowAfter',
        'addColumnAfter',
        'addColumnBefore',
        'deleteRow',
        'deleteColumn',
        'toggleHeaderRow',
        'splitCell',
        'deleteTable',
      ] as const)
    ](),
  ),
  // Merging needs a selection of two cells of one row.
  (random, editor) => {
    const pairs: [number, number][] = [];
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name !== 'tableRow') return;
      let before: number | null = null;
      node.forEach((_cell, offset) => {
        if (before !== null) pairs.push([before, pos + 1 + offset]);
        before = pos + 1 + offset;
      });
    });
    if (pairs.length === 0) return;
    const [anchorCell, headCell] = pick(random, pairs);
    editor.commands.setCellSelection({ anchorCell, headCell });
    editor.commands.mergeCells();
  },
  (_r, editor) => editor.commands.undo(),
  (_r, editor) => editor.commands.undo(),
  (_r, editor) => editor.commands.redo(),
];
