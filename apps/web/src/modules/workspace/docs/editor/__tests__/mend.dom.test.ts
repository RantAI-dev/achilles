// A tree the editor cannot show: read-only until it is mended, here or by somebody else.
import type { Editor } from '@tiptap/core';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { loadDocCodec, type PmNode } from '../../../../../lib/docCodec';
import { ManualClock } from '../../../../../lib/docSync/__tests__/support/clock';
import { Harness } from '../../../../../lib/docSync/__tests__/support/harness';
import { SERVER_ORIGIN } from '../../../../../lib/docSync/types';
import { detachDom } from '../../../../../test/dom';
import { createDocEditor, followSession } from '../docEditor';
import type { DocEditorEvent, DocEditorHandle } from '../parts';
import { broken, breaks, el, line, type Kind } from './brokenTrees';
import { block, caret, cell, fromServer, loaded, openDom, p, row, shared, type, unchanged, written } from './helpers';

const editors: Editor[] = [];
const handles: DocEditorHandle[] = [];

beforeAll(openDom);
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  for (const handle of handles.splice(0)) handle.destroy();
  document.body.innerHTML = '';
});
afterAll(detachDom);

interface Options {
  editable?: boolean;
  random?: number;
}

function open(doc: Y.Doc, { editable = true, random = 0.5 }: Options = {}) {
  const clock = new ManualClock();
  const reports: string[] = [];
  const editor = createDocEditor({
    doc,
    editable,
    clock,
    random: () => random,
    onBroken: () => reports.push('broken'),
    onMended: () => reports.push('mended'),
  });
  editors.push(editor);
  return { editor, clock, reports };
}

function pass(clock: ManualClock, ms: number): void {
  clock.time += ms;
  while (clock.runDue());
}

/** The binding renders a document on the next turn of the loop. */
const rendered = () => new Promise((done) => setTimeout(done, 0));

async function opened(options?: Options) {
  const doc = loaded(p('keep'), p('end'));
  const started = open(doc, options);
  await rendered();
  return { doc, ...started };
}

const violations = async (editor: Editor) => (await loadDocCodec()).validateDoc(editor.getJSON() as PmNode);
const KEPT = '<paragraph>keep</paragraph><paragraph>end</paragraph>';

describe.each(Object.keys(breaks) as Kind[])('%s', (kind) => {
  const { mended } = breaks[kind];

  test('is read-only, then mended, and the rest is as it was', async () => {
    const { doc, editor, clock, reports } = await opened();
    broken(doc, kind);
    expect(reports).toEqual(['broken']);
    expect(editor.isEditable).toBe(false);

    pass(clock, 1100);
    expect(shared(doc)).toBe(mended);
    expect(reports).toEqual(['broken', 'mended']);
    expect(editor.isEditable).toBe(true);
    expect(await violations(editor)).toEqual([]);
    fromServer(doc, (root) => root.push([line('after')]));
    expect(editor.getText()).toContain('after');
  });

  test('that two editors mend at the same moment ends the same on both sides', async () => {
    const one = await opened();
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(one.doc), SERVER_ORIGIN);
    const two = { doc: other, ...open(other) };
    await rendered();
    const people = [one, two];
    broken(one.doc, kind);
    Y.applyUpdate(two.doc, Y.encodeStateAsUpdate(one.doc), SERVER_ORIGIN);

    const sent = people.map(({ doc }) => {
      const out: Uint8Array[] = [];
      doc.on('update', (update: Uint8Array, origin: unknown) => origin !== SERVER_ORIGIN && out.push(update));
      return out;
    });
    for (const { clock } of people) pass(clock, 1100);
    expect(sent.map((out) => out.length)).toEqual([1, 1]);
    Y.applyUpdate(two.doc, sent[0][0], SERVER_ORIGIN);
    Y.applyUpdate(one.doc, sent[1][0], SERVER_ORIGIN);

    expect(shared(one.doc)).toBe(shared(two.doc));
    for (const { editor } of people) {
      expect(editor.isEditable).toBe(true);
      expect(await violations(editor)).toEqual([]);
    }
    expect(one.editor.getJSON()).toEqual(two.editor.getJSON());
  });

  test('that somebody else mends first is shown again, and nothing is written here', async () => {
    const { doc, editor, clock, reports } = await opened();
    broken(doc, kind);
    fromServer(doc, (root) => {
      root.delete(0, root.length);
      root.insert(0, [line('theirs')]);
    });
    expect(reports).toEqual(['broken', 'mended']);
    const before = written(doc);
    pass(clock, 5000);
    expect(unchanged(doc, before)).toBe(true);
    expect(editor.getText()).toBe('theirs');
    expect(editor.isEditable).toBe(true);
  });
});

describe('when it mends', () => {
  test.each([
    [0, 200],
    [1, 2000],
  ])('waits %d of the spread: %d ms', async (random, wait) => {
    const { doc, clock, reports } = await opened({ random });
    broken(doc, 'an empty quote');
    pass(clock, wait - 1);
    expect(reports).toEqual(['broken']);
    pass(clock, 1);
    expect(reports).toEqual(['broken', 'mended']);
  });

  test('never for one who may not edit, until they may', async () => {
    const { doc, editor, clock } = await opened({ editable: false });
    broken(doc, 'an empty quote');
    const before = written(doc);
    pass(clock, 60_000);
    expect(unchanged(doc, before)).toBe(true);

    editor.setEditable(true, false);
    expect(editor.isEditable).toBe(false);
    pass(clock, 1100);
    expect(shared(doc)).toBe(breaks['an empty quote'].mended);
  });

  test('not when the right to edit went before the wait ended', async () => {
    const { doc, editor, clock } = await opened();
    broken(doc, 'an empty quote');
    editor.setEditable(false, false);
    const before = written(doc);
    pass(clock, 60_000);
    expect(unchanged(doc, before)).toBe(true);
  });

  test('a document that was so when it opened', async () => {
    const doc = loaded(p('keep'), p('end'));
    fromServer(doc, (root) => root.insert(0, [el('blockquote')]));
    const { editor, clock, reports } = open(doc);
    await rendered();
    expect(reports).toEqual(['broken']);
    pass(clock, 1100);
    expect(shared(doc)).toBe(breaks['an empty quote'].mended);
    expect(editor.isEditable).toBe(true);
  });

  test('not a row that a cell above reaches into', async () => {
    const tall = { ...cell('tall'), attrs: { rowspan: 2 } };
    const doc = loaded(block('table', [row(tall), row()]), p('end'));
    const { editor, clock, reports } = open(doc);
    await rendered();
    const before = written(doc);
    pass(clock, 60_000);
    expect(reports).toEqual([]);
    expect(editor.isEditable).toBe(true);
    expect(unchanged(doc, before)).toBe(true);
  });
});

describe('what a mend leaves', () => {
  test('what it cannot mend stays read-only, and is tried again only once the document changes', async () => {
    const { doc, editor, clock, reports } = await opened();
    // Text straight in a quote: taking it out would lose it.
    fromServer(doc, (root) => root.insert(0, [el('blockquote', new Y.XmlText('loose'))]));
    const before = written(doc);
    pass(clock, 1100);
    expect(unchanged(doc, before)).toBe(true);
    expect(reports).toEqual(['broken']);
    expect(editor.isEditable).toBe(false);
    caret(editor, 'end');
    expect(clock.nextDue()).toBe(Infinity);

    fromServer(doc, (root) => root.push([line('later')]));
    expect(clock.nextDue()).not.toBe(Infinity);
  });

  test('never loses the text of a row that has no cell', async () => {
    const { doc, editor, clock } = await opened();
    const first = () => el('tableRow', el('tableCell', line('a')));
    fromServer(doc, (root) => root.insert(0, [el('table', first(), el('tableRow', new Y.XmlText('loose')))]));
    pass(clock, 1100);
    expect(shared(doc)).toContain('loose');
    expect(editor.isEditable).toBe(false);
  });

  test('writes nothing once the one who was told destroyed the editor', async () => {
    const doc = loaded(p('keep'));
    const clock = new ManualClock();
    const editor: Editor = createDocEditor({
      doc,
      editable: true,
      clock,
      random: () => 0.5,
      onBroken: () => editor.destroy(),
    });
    await rendered();
    broken(doc, 'an empty quote');
    const before = written(doc);
    pass(clock, 60_000);
    expect(editor.isDestroyed).toBe(true);
    expect(unchanged(doc, before)).toBe(true);
  });

  test('mends the rest beside what it cannot, once', async () => {
    const { doc, clock } = await opened();
    fromServer(doc, (root) => root.insert(0, [el('blockquote', new Y.XmlText('loose')), el('bulletList')]));
    pass(clock, 1100);
    expect(shared(doc)).toBe(`<blockquote>loose</blockquote>${KEPT}`);
    expect(clock.nextDue()).toBe(Infinity);
  });

  test('takes away a table whose rows are all bare, and mends what that empties', async () => {
    const { doc, clock } = await opened();
    fromServer(doc, (root) => root.insert(0, [el('blockquote', el('table', el('tableRow'), el('tableRow')))]));
    pass(clock, 1100);
    expect(shared(doc)).toBe(`<blockquote><paragraph></paragraph></blockquote>${KEPT}`);
  });

  test('is not taken back by undo', async () => {
    const { doc, editor, clock } = await opened();
    caret(editor, 'end');
    type(editor, '!');
    broken(doc, 'an empty quote');
    pass(clock, 1100);
    editor.commands.undo();
    expect(shared(doc)).toBe(breaks['an empty quote'].mended);
    editor.commands.undo();
    expect(shared(doc)).toBe(breaks['an empty quote'].mended);
  });
});

describe('through a session', () => {
  async function live(h = new Harness()) {
    const tab = h.tab();
    const session = tab.open();
    const clock = new ManualClock();
    const handle = followSession(session, { clock, random: () => 0.5 });
    handles.push(handle);
    await h.settle();
    return { h, session, handle, clock, editor: () => handle.getEditor()! };
  }

  test('a mend goes to the server as this person’s change', async () => {
    const { h, session, clock } = await live();
    h.room.edit((root) => root.insert(0, [el('blockquote')]));
    await h.settle();
    pass(clock, 1100);
    expect(session.getSnapshot().unsent).toBe(1);
    await h.settle();
    expect(h.room.doc.getXmlFragment('default').toString()).toStartWith('<blockquote><paragraph></paragraph>');
  });

  test('one who hears of it late hears it at once', async () => {
    const { h, handle } = await live();
    h.room.edit((root) => root.insert(0, [el('blockquote')]));
    await h.settle();
    const events: DocEditorEvent[] = [];
    handle.onEvent((event) => events.push(event));
    expect(events).toEqual([{ kind: 'broken' }]);
  });

  test('a new right to edit does not open a broken document', async () => {
    const h = new Harness();
    h.room.setRole('ada', 'viewer');
    const { editor, session } = await live(h);
    h.room.edit((root) => root.insert(0, [el('table', el('tableRow'))]));
    await h.settle();
    h.room.setRole('ada', 'editor');
    h.room.drop();
    await h.advance(60_000);
    expect(session.getSnapshot().editable).toBe(true);
    expect(editor().isEditable).toBe(false);
  });
});
