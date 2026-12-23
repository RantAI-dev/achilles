// The editor over the real session and the fake room.
import type { Editor } from '@tiptap/core';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { ManualClock } from '../../../../../lib/docSync/__tests__/support/clock';
import { fragmentOf, linesOf, paragraph, textAt } from '../../../../../lib/docSync/__tests__/support/docs';
import { Harness } from '../../../../../lib/docSync/__tests__/support/harness';
import { TAG, updateFrame } from '../../../../../lib/docSync/__tests__/support/wire';
import { SERVER_ORIGIN } from '../../../../../lib/docSync/types';
import { detachDom } from '../../../../../test/dom';
import { followSession } from '../docEditor';
import type { DocEditorHandle } from '../parts';
import { caret, lookAround, openDom, pasteText, type, unchanged, written } from './helpers';

const following: DocEditorHandle[] = [];

beforeAll(openDom);
afterEach(() => {
  for (const one of following.splice(0)) one.destroy();
  document.body.innerHTML = '';
});
afterAll(detachDom);

function start(h: Harness) {
  const tab = h.tab();
  const session = tab.open();
  const reports = { broken: 0, mended: 0, editors: [] as (Editor | null)[] };
  const element = document.body.appendChild(document.createElement('div'));
  // A clock of its own that no test moves: nothing is mended here unless somebody else does it.
  const follow = followSession(session, { element, clock: new ManualClock() });
  follow.onEvent((event) => {
    if (event.kind === 'broken') reports.broken += 1;
    if (event.kind === 'mended') reports.mended += 1;
  });
  follow.subscribe(() => reports.editors.push(follow.getEditor()));
  following.push(follow);
  return { tab, session, follow, reports, element, editor: () => follow.getEditor()! };
}

async function live(h = new Harness()) {
  const started = start(h);
  await h.settle();
  expect(started.session.getSnapshot().phase).toBe('live');
  return { h, ...started };
}

const shownLines = (editor: Editor) => (editor.getJSON().content ?? []).map((node) => JSON.stringify(node));
const sent = (h: Harness) => h.room.connections.flatMap((conn) => conn.framesOf(TAG.update));

const attempts: Record<string, (editor: Editor) => void> = {
  typing: (editor) => type(editor, 'x'),
  'a command': (editor) => editor.commands.toggleBulletList(),
  'a paste': (editor) => pasteText(editor, 'x'),
  'an input rule': (editor) => {
    caret(editor, 1);
    type(editor, '# ');
  },
  undo: (editor) => {
    editor.commands.undo();
    editor.commands.keyboardShortcut('Mod-z');
  },
  'a direct dispatch': (editor) => editor.view.dispatch(editor.state.tr.insertText('x', 1)),
};

describe('before the first SYNC', () => {
  test('the text is shown and nobody can change it', async () => {
    const h = new Harness();
    h.room.holdSync();
    const { session, editor, tab } = start(h);
    await h.settle();

    expect(session.getSnapshot().phase).toBe('joining');
    expect(editor().getText()).toContain('Shared plan');
    expect(editor().isEditable).toBe(false);
    expect(editor().view.dom.getAttribute('contenteditable')).toBe('false');

    const doc = session.getSnapshot().doc!;
    const before = written(doc);
    const shown = editor().getJSON();
    for (const attempt of Object.values(attempts)) {
      caret(editor(), 'end');
      attempt(editor());
      expect(editor().getJSON()).toEqual(shown);
    }
    lookAround(editor());
    expect(unchanged(doc, before)).toBe(true);
    expect(session.getSnapshot().unsent).toBe(0);
    expect(tab.saves).toEqual([]);

    h.room.releaseSync();
    await h.settle();
    expect(sent(h)).toEqual([]);
    expect(editor().isEditable).toBe(true);
    caret(editor(), 'end');
    type(editor(), '!');
    expect(session.getSnapshot().unsent).toBe(1);
    await h.settle();
    expect(linesOf(h.room.doc)).toEqual(['Shared plan', 'Second point!']);
  });

  test('a viewer stays read-only after it', async () => {
    const h = new Harness();
    h.room.setRole('ada', 'viewer');
    const { editor, session } = await live(h);
    const before = written(session.getSnapshot().doc!);
    for (const attempt of Object.values(attempts)) attempt(editor());
    lookAround(editor());
    await h.settle();
    expect(editor().isEditable).toBe(false);
    expect(unchanged(session.getSnapshot().doc!, before)).toBe(true);
    expect(sent(h)).toEqual([]);
  });
});

describe('following the session', () => {
  test('a change from another person leaves the caret where it was in the text', async () => {
    const { h, editor } = await live();
    const at = () => editor().state.selection.$from;
    caret(editor(), editor().state.doc.child(0).nodeSize + 1 + 'Second'.length);
    h.room.edit((fragment) => fragment.insert(0, [paragraph('Above')]));
    h.room.edit(() => textAt(h.room.doc, 2).insert(0, 'The '));
    await h.settle();
    expect(at().parent.textContent).toBe('The Second point');
    expect(at().parent.textContent.slice(0, at().parentOffset)).toBe('The Second');
  });

  // One person makes the words code while another underlines them; the shared text keeps both.
  test('marks two people merged do not stop the editor from following', async () => {
    const { h, editor, reports } = await live();
    h.room.edit(() => textAt(h.room.doc, 0).format(0, 6, { code: {}, underline: {} }));
    await h.settle();
    h.room.edit((root) => root.push([paragraph('later')]));
    await h.settle();
    h.room.edit((root) => root.push([paragraph('latest')]));
    await h.settle();
    expect(reports.broken).toBe(0);
    expect(editor().getText()).toContain('latest');
    expect(editor().isEditable).toBe(true);
    caret(editor(), 'end');
    type(editor(), '!');
    await h.settle();
    expect(linesOf(h.room.doc).slice(-2)).toEqual(['later', 'latest!']);
  });

  test('the editor stays editable while the session reconnects', async () => {
    const { h, editor, session } = await live();
    h.room.drop();
    await h.step();
    expect(session.getSnapshot().phase).toBe('reconnecting');
    expect(editor().isEditable).toBe(true);
  });

  test('editable follows the session', async () => {
    const { h, editor, session } = await live();
    h.room.setRole('ada', 'viewer');
    await h.advance(5_000);
    expect(session.getSnapshot().editable).toBe(false);
    expect(editor().isEditable).toBe(false);
  });

  test('a new document gets a new editor, and the old one writes to neither', async () => {
    const { h, editor, session, reports, element } = await live();
    const oldEditor = editor();
    const { view } = oldEditor;
    const oldDom = view.dom;
    const oldDoc = session.getSnapshot().doc!;
    const state = new Y.Doc();
    fragmentOf(state).insert(0, [paragraph('Restored')]);
    h.room.restore(Y.encodeStateAsUpdate(state));
    await h.advance(60_000);

    const doc = session.getSnapshot().doc!;
    expect(doc).not.toBe(oldDoc);
    expect(oldEditor.isDestroyed).toBe(true);
    expect(editor()).not.toBe(oldEditor);
    expect(reports.editors.at(-1)).toBe(editor());
    expect(element.querySelectorAll('.tiptap')).toHaveLength(1);
    expect(editor().getText()).toBe('Restored');

    const before = [written(oldDoc), written(doc)];
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', 'late');
    oldDom.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    view.dispatch(view.state.tr.insertText('late', 1));
    expect(unchanged(oldDoc, before[0])).toBe(true);
    expect(unchanged(doc, before[1])).toBe(true);
    expect(editor().isEditable).toBe(true);
  });

  test('destroy takes the editor away and follows no more', async () => {
    const { h, follow, editor, element, reports } = await live();
    const last = editor();
    follow.destroy();
    expect(last.isDestroyed).toBe(true);
    expect(follow.getEditor()).toBeNull();
    const seen = reports.editors.length;
    h.room.setRole('ada', 'viewer');
    await h.advance(5_000);
    expect(element.childNodes).toHaveLength(0);
    expect(reports.editors).toHaveLength(seen);
  });

  test('a broken editor that a new document replaces is reported as mended', async () => {
    const { h, editor, reports } = await live();
    h.room.edit((root) => root.insert(0, [new Y.XmlElement('bulletList')]));
    await h.settle();
    expect(reports).toMatchObject({ broken: 1, mended: 0 });
    const state = new Y.Doc();
    fragmentOf(state).insert(0, [paragraph('Restored')]);
    h.room.restore(Y.encodeStateAsUpdate(state));
    await h.advance(60_000);
    expect(reports).toMatchObject({ broken: 1, mended: 1 });
    expect(editor().isEditable).toBe(true);
    expect(editor().getText()).toBe('Restored');
  });
});

const el = (name: string, ...children: (Y.XmlElement | Y.XmlText)[]) => {
  const node = new Y.XmlElement(name);
  node.insert(0, children);
  return node;
};
const first = (node: Y.XmlFragment | Y.XmlElement, ...path: number[]) =>
  path.reduce((at, index) => at.get(index) as Y.XmlElement, node as Y.XmlElement);

/** Each is inserted before the two paragraphs, then mended at the place that was missing. */
const broken: Record<string, { tree: () => Y.XmlElement; mend: (fragment: Y.XmlFragment) => void }> = {
  'an empty list': {
    tree: () => el('bulletList'),
    mend: (root) => first(root, 0).insert(0, [el('listItem', paragraph('mended'))]),
  },
  'a list item without a paragraph': {
    tree: () => el('bulletList', el('listItem')),
    mend: (root) => first(root, 0, 0).insert(0, [paragraph('mended')]),
  },
  'an empty quote': { tree: () => el('blockquote'), mend: (root) => first(root, 0).insert(0, [paragraph('mended')]) },
  'a table without rows': {
    tree: () => el('table'),
    mend: (root) => first(root, 0).insert(0, [el('tableRow', el('tableCell', paragraph('mended')))]),
  },
  'an empty cell': {
    tree: () => el('table', el('tableRow', el('tableCell'))),
    mend: (root) => first(root, 0, 0, 0).insert(0, [paragraph('mended')]),
  },
  'a nested list first': {
    tree: () => el('bulletList', el('listItem', el('bulletList', el('listItem', paragraph('inner'))))),
    mend: (root) => first(root, 0, 0).insert(0, [paragraph('mended')]),
  },
  'a row without cells': {
    tree: () => el('table', el('tableRow', el('tableCell', paragraph('a'))), el('tableRow')),
    mend: (root) => first(root, 0, 1).insert(0, [el('tableCell', paragraph('mended'))]),
  },
  'everything deleted': { tree: () => null as never, mend: (root) => root.insert(0, [paragraph('mended')]) },
};

describe('a document the schema cannot show', () => {
  for (const [name, { tree, mend }] of Object.entries(broken)) {
    const breakIt = (root: Y.XmlFragment) => {
      if (name === 'everything deleted') root.delete(0, root.length);
      else root.insert(0, [tree()]);
    };

    test(`${name}: read-only and untouched, and whole again once mended`, async () => {
      const { h, editor, session, reports } = await live();
      h.room.edit(breakIt);
      await h.settle();
      const doc = session.getSnapshot().doc!;
      expect(reports.broken).toBe(1);
      expect(editor().isEditable).toBe(false);

      const before = written(doc);
      for (const attempt of Object.values(attempts)) attempt(editor());
      lookAround(editor());
      expect(unchanged(doc, before)).toBe(true);
      expect(reports.broken).toBe(1);

      h.room.edit(mend);
      await h.settle();
      expect(reports).toMatchObject({ broken: 1, mended: 1 });
      expect(editor().isEditable).toBe(true);
      expect(editor().getText()).toContain('mended');

      h.room.edit((root) => root.push([paragraph('later')]));
      await h.settle();
      expect(editor().getText()).toContain('later');
      expect(sent(h)).toEqual([]);
      caret(editor(), 'end');
      type(editor(), '!');
      await h.settle();
      expect(linesOf(h.room.doc).at(-1)).toBe('later!');
    });

    test(`${name}: the same when it is already so on opening`, async () => {
      const h = new Harness();
      breakIt(fragmentOf(h.room.doc));
      const before = written(h.room.doc);
      const { editor, session, reports } = await live(h);
      if (name === 'everything deleted') {
        // A fragment that never had content reads as a new document, which is not broken.
        expect(reports.broken).toBeLessThanOrEqual(1);
      } else {
        expect(reports.broken).toBe(1);
        expect(editor().isEditable).toBe(false);
      }
      lookAround(editor());
      await h.settle();
      expect(sent(h)).toEqual([]);
      expect(unchanged(h.room.doc, before)).toBe(true);

      h.room.edit(mend);
      await h.settle();
      expect(editor().getText()).toContain('mended');
      expect(editor().isEditable).toBe(true);
      expect(session.getSnapshot().unsent).toBe(0);
    });
  }
});

test('a listener that comes after a broken document was opened still hears it', async () => {
  const { session } = await live();
  const doc = session.getSnapshot().doc!;
  doc.transact(() => doc.getXmlFragment('default').insert(0, [new Y.XmlElement('bulletList')]), SERVER_ORIGIN);
  const second = followSession(session);
  following.push(second);
  const heard: string[] = [];
  second.onEvent((event) => heard.push(event.kind));
  expect(heard).toEqual(['broken']);
});

test('text that went with a block somebody else wrote anew is reported through the session', async () => {
  const h = new Harness();
  const { session } = await live(h);
  const follow = followSession(session, { clock: h.clock });
  following.push(follow);
  const lost: unknown[] = [];
  follow.onEvent((event) => event.kind === 'textLost' && lost.push(event.text));
  // The room has not seen the typing when it writes the block anew.
  h.room.edit((fragment) => {
    const old = textAt(h.room.doc, 0).toString();
    fragment.delete(0, 1);
    fragment.insert(0, [paragraph(old)]);
  });
  caret(follow.getEditor()!, 2);
  type(follow.getEditor()!, 'mine');
  await h.settle();
  h.clock.time += 1000;
  while (h.clock.runDue());
  expect(lost).toEqual([[{ type: 'paragraph', content: [{ type: 'text', text: 'mine' }] }]]);
});

test.each([
  ['alone', false],
  ['and a complete state behind it', true],
])('a split that waited for the reconnect, %s, reports the words it took', async (_name, completeState) => {
  const h = new Harness();
  const { tab, session } = await live(h);
  const follow = followSession(session, { clock: h.clock });
  following.push(follow);
  const lost: unknown[] = [];
  follow.onEvent((event) => event.kind === 'textLost' && lost.push(event.text));
  const splitter = new Y.Doc();
  Y.applyUpdate(splitter, h.room.snapshot());

  tab.setOnline(false);
  h.room.drop();
  await h.settle();
  caret(follow.getEditor()!, 2);
  type(follow.getEditor()!, 'mine');
  h.room.holdAcks();
  tab.setOnline(true);
  for (let i = 0; i < 40 && session.getSnapshot().phase !== 'draining'; i += 1) await h.advance(500);
  expect(session.getSnapshot().phase).toBe('draining');

  // Somebody who has not seen the typing splits the block it went into.
  const known = Y.encodeStateVector(splitter);
  const old = textAt(splitter, 0).toString();
  splitter.transact(() => {
    fragmentOf(splitter).delete(0, 1);
    fragmentOf(splitter).insert(0, [paragraph(old.slice(0, 3)), paragraph(old.slice(3))]);
  });
  const deliver = (update: Uint8Array) => {
    Y.applyUpdate(h.room.doc, update);
    h.room.last().send(updateFrame(h.room.generation, update));
  };
  deliver(Y.encodeStateAsUpdate(splitter, known));
  if (completeState) deliver(h.room.snapshot());
  await h.settle();
  expect(session.getSnapshot().phase).toBe('draining');

  h.room.releaseAcks();
  await h.settle();
  expect(session.getSnapshot().phase).toBe('live');
  h.clock.time += 1000;
  while (h.clock.runDue());
  expect(lost).toEqual([[{ type: 'paragraph', content: [{ type: 'text', text: 'mine' }] }]]);
});
