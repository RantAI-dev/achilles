// The anchor and the quote of a selection, and back (docs/doc-comments.md "Anchors and quotes").
import type { Editor } from '@tiptap/core';
import { CellSelection } from '@tiptap/pm/tables';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { isItemAnchor } from '../../../../../demo/docCommentAnchor';
import type { PmNode } from '../../../../../lib/docCodec';
import { detachDom } from '../../../../../test/dom';
import { createDocEditor } from '../../editor/docEditor';
import { block, cell, fromServer, loaded, openDom, p, row, text } from '../../editor/__tests__/helpers';
import { anchorSelection, findText, resolveAnchor, type AnchorDraft } from '../anchors';

const editors: Editor[] = [];
const PERSON = '11111111-1111-4111-8111-111111111111';
const BLOB = '/v1/blobs/22222222-2222-4222-8222-222222222222';

beforeAll(openDom);
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  document.body.innerHTML = '';
});
afterAll(detachDom);

function open(...blocks: PmNode[]) {
  const doc = loaded(...blocks);
  const editor = createDocEditor({ doc, editable: true });
  editors.push(editor);
  return { doc, editor };
}

/** The position before the first character of `needle`. */
function at(editor: Editor, needle: string): number {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    const index = node.isText ? node.text!.indexOf(needle) : -1;
    if (found < 0 && index >= 0) found = pos + index;
  });
  if (found < 0) throw new Error(`no "${needle}" in the document`);
  return found;
}

function select(editor: Editor, from: number, to: number): AnchorDraft | null {
  editor.commands.setTextSelection({ from, to });
  return anchorSelection(editor.state, 3);
}

const around = (editor: Editor, needle: string) => select(editor, at(editor, needle), at(editor, needle) + needle.length);

function positions(draft: AnchorDraft) {
  return [draft.anchor.start, draft.anchor.end].map((value) =>
    Y.decodeRelativePosition(Uint8Array.from(atob(value), (c) => c.charCodeAt(0))),
  );
}

/** What the anchor finds now, as text. */
function found(editor: Editor, draft: AnchorDraft, now = draft.generation): string | null {
  const range = findText(editor.state, draft, now);
  return range && editor.state.doc.textBetween(range.from, range.to, '\n', '\ufffc');
}

function draftOf(editor: Editor, draft: AnchorDraft | null): AnchorDraft {
  expect(draft === null).toBe(false);
  // Both ends name an item, the start on the right of its place and the end on the left.
  const [start, end] = positions(draft!);
  expect([start.item === null, start.assoc, end.item === null, end.assoc]).toEqual([false, 0, false, -1]);
  expect(isItemAnchor(draft!.anchor.start) && isItemAnchor(draft!.anchor.end)).toBe(true);
  expect(found(editor, draft!)).toBe(draft!.quotedText);
  return draft!;
}

describe('a selection becomes an anchor and back', () => {
  test('words inside a paragraph', () => {
    const { editor } = open(p('Launch is in November'));
    const draft = draftOf(editor, around(editor, 'is in'));
    expect(draft.quotedText).toBe('is in');
    expect(draft.generation).toBe(3);
  });

  test('up to the end of a paragraph and from the end of one', () => {
    const { editor } = open(p('Launch is in November'), p('Venue is booked'));
    expect(draftOf(editor, around(editor, 'November')).quotedText).toBe('November');
    const endOfFirst = at(editor, 'November') + 'November'.length;
    const draft = draftOf(editor, select(editor, endOfFirst, at(editor, 'Venue') + 5));
    expect(draft.quotedText).toBe('Venue');
    expect(draft.quotedText).toBe(found(editor, draft)!);
  });

  test('emoji and combining marks, also when the selection cuts a pair', () => {
    const { editor } = open(p('Ship 🚀 the Cafe\u0301 menu'));
    expect(draftOf(editor, around(editor, '🚀 the Cafe\u0301')).quotedText).toBe('🚀 the Cafe\u0301');
    const rocket = at(editor, '🚀');
    expect(draftOf(editor, select(editor, rocket + 1, rocket + 2)).quotedText).toBe('🚀');
  });

  test('an image, a mention and a rule are one object character each', () => {
    const mention = block('mention', [], { id: PERSON, label: 'Maya Chen' });
    const image = block('image', [], { src: BLOB });
    const { editor } = open(
      block('paragraph', [text('Ask '), mention, text(' today')]),
      image,
      block('horizontalRule'),
      p('After'),
    );
    const draft = draftOf(editor, select(editor, at(editor, 'Ask'), at(editor, 'After') + 5));
    expect(draft.quotedText).toBe('Ask \ufffc today\n\ufffc\n\ufffc\nAfter');
    const only = at(editor, 'Ask') + 4;
    expect(draftOf(editor, select(editor, only, only + 1)).quotedText).toBe('\ufffc');
    let imageAt = -1;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'image') imageAt = pos;
    });
    editor.commands.setNodeSelection(imageAt);
    expect(draftOf(editor, anchorSelection(editor.state, 3)).quotedText).toBe('\ufffc');
  });

  test('over several blocks, with lists between', () => {
    const { editor } = open(
      block('heading', [text('Plan')], { level: 2 }),
      block('bulletList', [block('listItem', [p('Book the hall')]), block('listItem', [p('Send invites')])]),
    );
    const draft = draftOf(editor, select(editor, at(editor, 'Plan') + 2, at(editor, 'Send') + 4));
    expect(draft.quotedText).toBe('an\nBook the hall\nSend');
  });

  test('table cells, as text and as a selection of cells', () => {
    const { editor } = open(block('table', [block('tableRow', [cell('North'), cell('South')]), row(cell('East'), cell('West'))]));
    expect(draftOf(editor, select(editor, at(editor, 'North'), at(editor, 'South') + 5)).quotedText).toBe('North\nSouth');
    const cells: number[] = [];
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'tableCell') cells.push(pos);
    });
    editor.view.dispatch(editor.state.tr.setSelection(CellSelection.create(editor.state.doc, cells[0], cells[1])));
    expect(draftOf(editor, anchorSelection(editor.state, 3)).quotedText).toBe('North\nSouth');
  });

  test('the quote stops after 500 code points', () => {
    const { editor } = open(p('🚀'.repeat(600)));
    const draft = select(editor, 1, editor.state.doc.content.size - 1)!;
    expect(draft.quotedText).toBe('🚀'.repeat(500));
    expect([...found(editor, draft)!].length).toBe(600);
    expect(findText(editor.state, draft, 4) === null).toBe(false);
  });

  test('nothing to anchor: no selection, or only empty paragraphs', () => {
    const { editor } = open(p('Launch'), p(), p(), p('Venue'));
    expect(select(editor, 2, 4) === null).toBe(false);
    expect(select(editor, 3, 3) === null).toBe(true);
    const firstEmpty = at(editor, 'Launch') + 'Launch'.length + 1;
    expect(select(editor, firstEmpty + 1, firstEmpty + 3) === null).toBe(true);
  });
});

describe('an anchor in the document of now', () => {
  test('follows its text when others write before it', () => {
    const { doc, editor } = open(p('Launch is in November'));
    const draft = draftOf(editor, around(editor, 'November'));
    fromServer(doc, (fragment) => ((fragment.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, 'The big '));
    expect(found(editor, draft)).toBe('November');
    editor.commands.insertContentAt(1, 'So: ');
    expect(found(editor, draft)).toBe('November');
  });

  test('finds nothing once its text is removed, alone or with its block', () => {
    const { editor } = open(p('Launch is in November'), p('Venue is booked'));
    const words = draftOf(editor, around(editor, 'in November'));
    const venue = draftOf(editor, around(editor, 'Venue'));
    editor.commands.deleteRange({ from: at(editor, 'in November'), to: at(editor, 'in November') + 11 });
    expect(resolveAnchor(editor.state, words.anchor) === null).toBe(true);
    expect(found(editor, venue)).toBe('Venue');
    const second = editor.state.doc.child(0).nodeSize;
    editor.commands.deleteRange({ from: second, to: editor.state.doc.content.size });
    expect(resolveAnchor(editor.state, venue.anchor) === null).toBe(true);
  });

  test('keeps a changed text in its own generation, not in another one', () => {
    const { editor } = open(p('Launch is in November'));
    const draft = draftOf(editor, around(editor, 'in November'));
    expect(found(editor, draft, 4)).toBe('in November');
    editor.commands.insertContentAt(at(editor, 'November'), 'late ');
    expect(found(editor, draft)).toBe('in late November');
    expect(found(editor, draft, 4) === null).toBe(true);
  });

  test('takes bytes it cannot read for nothing', () => {
    const { editor } = open(p('Launch'));
    expect(resolveAnchor(editor.state, { start: 'not base64!', end: 'AAAA' }) === null).toBe(true);
    expect(resolveAnchor(editor.state, { start: btoa('\u0009'), end: btoa('\u0009') }) === null).toBe(true);
  });
});
