// What the editor writes to the shared document: only what this person changed, and only while
// they may.
import type { Editor } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { redo, undo, yUndoPluginKey } from '@tiptap/y-tiptap';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import type * as Y from 'yjs';
import * as Yjs from 'yjs';
import { SERVER_ORIGIN } from '../../../../../lib/docSync/types';
import { detachDom } from '../../../../../test/dom';
import { createDocEditor } from '../docEditor';
import {
  block,
  caret,
  cell,
  fromServer,
  loaded,
  lookAround,
  openDom,
  p,
  pasteText,
  row,
  shared,
  text,
  type,
  unchanged,
  written,
} from './helpers';

const editors: Editor[] = [];
const open = (doc: Y.Doc, editable = true, element?: HTMLElement) => {
  const editor = createDocEditor({ doc, editable, element });
  editors.push(editor);
  return editor;
};

beforeAll(openDom);
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  document.body.innerHTML = '';
});
afterAll(detachDom);

const unevenTable = block('table', [row(cell('a'), cell('b')), row(cell('c'))]);
const odd = {
  'ends with a heading': [p('one'), block('heading', [text('two')], { level: 2 })],
  'holds an uneven table': [unevenTable, p('after')],
  'holds an empty paragraph': [p('one'), p(), p('three')],
  'holds a row without cells': [block('table', [row(cell('a')), row()]), p('after')],
  'holds an ordered list and a check list': [
    block('orderedList', [block('listItem', [p('a')])], { start: 4 }),
    block('taskList', [block('taskItem', [p('b')], { checked: true })]),
  ],
};

describe('binding a loaded document writes nothing', () => {
  for (const [name, blocks] of Object.entries(odd)) {
    for (const [who, editable] of [
      ['an editor', true],
      ['a viewer', false],
    ] as const) {
      test(`that ${name}, for ${who}`, () => {
        const doc = loaded(...blocks);
        const before = written(doc);
        const editor = open(doc, editable);
        lookAround(editor);
        editor.setEditable(!editable);
        editor.setEditable(editable);
        lookAround(editor);
        expect(unchanged(doc, before)).toBe(true);

        editor.setEditable(true);
        caret(editor, 'end');
        type(editor, 'x');
        expect(unchanged(doc, before)).toBe(false);
      });
    }
  }

  test('also when the document is empty', () => {
    const doc = new Yjs.Doc();
    const before = written(doc);
    lookAround(open(doc));
    expect(unchanged(doc, before)).toBe(true);
  });
});

describe('who may change the document', () => {
  test('a person who types is written', () => {
    const doc = loaded(p('ab'));
    const editor = open(doc);
    caret(editor, 'end');
    type(editor, 'c');
    expect(shared(doc)).toBe('<paragraph>abc</paragraph>');
  });

  test('a repair Tiptap makes after a remote change is not written', () => {
    const doc = loaded(p('one'));
    const editor = open(doc);
    const table = new Yjs.XmlElement('table');
    fromServer(doc, (fragment) => {
      fragment.insert(1, [table]);
      for (const cells of [2, 1]) {
        const line = new Yjs.XmlElement('tableRow');
        table.insert(table.length, [line]);
        for (let i = 0; i < cells; i += 1) {
          const one = new Yjs.XmlElement('tableCell');
          line.insert(i, [one]);
          one.insert(0, [new Yjs.XmlElement('paragraph')]);
        }
      }
    });
    const before = written(doc);
    lookAround(editor);
    expect(unchanged(doc, before)).toBe(true);
    expect(editor.getJSON().content?.[1].content?.[1].content).toHaveLength(1);
  });

  test('an address somebody else typed stays text', () => {
    const doc = loaded(p('see '));
    const editor = open(doc);
    fromServer(doc, (fragment) => {
      const run = (fragment.get(0) as Y.XmlElement).get(0) as Y.XmlText;
      run.insert(run.length, 'www.example.com ');
    });
    lookAround(editor);
    expect(shared(doc)).toBe('<paragraph>see www.example.com </paragraph>');
  });

  test('an appended change counts with the change of the person', () => {
    const doc = loaded(p('see'));
    const editor = open(doc);
    caret(editor, 'end');
    type(editor, ' www.example.com ');
    expect(shared(doc)).toContain('<link');
    expect(shared(doc)).toContain('http://www.example.com');
  });

  test('a change appended to a transaction that changed nothing is dropped', () => {
    const doc = loaded(p('ab'));
    const editor = open(doc);
    editor.registerPlugin(
      new Plugin({
        appendTransaction: (transactions, _old, state) =>
          transactions.some((tr) => tr.getMeta('poke')) ? state.tr.insertText('!', 1) : null,
      }),
    );
    const before = written(doc);
    editor.view.dispatch(editor.state.tr.setMeta('poke', true));
    expect(unchanged(doc, before)).toBe(true);
    expect(editor.getText()).toBe('ab');

    editor.view.dispatch(editor.state.tr.insertText('c', 3).setMeta('poke', true));
    expect(shared(doc)).toBe('<paragraph>!abc</paragraph>');
  });
});

describe('an editor that may not be edited', () => {
  const attempts: Record<string, (editor: Editor) => void> = {
    typing: (editor) => type(editor, 'x'),
    'an input rule': (editor) => {
      caret(editor, 1);
      type(editor, '# ');
    },
    'a command': (editor) => editor.commands.insertContent('x'),
    'a paste': (editor) => pasteText(editor, 'x'),
    'a direct dispatch': (editor) => editor.view.dispatch(editor.state.tr.insertText('x', 1)),
    'a split': (editor) => editor.commands.splitBlock(),
  };

  for (const [name, attempt] of Object.entries(attempts)) {
    test(`is not changed by ${name}`, () => {
      const doc = loaded(p('ab'));
      const editor = open(doc, false);
      const before = written(doc);
      const shown = editor.getJSON();
      caret(editor, 'end');
      attempt(editor);
      expect(unchanged(doc, before)).toBe(true);
      expect(editor.getJSON()).toEqual(shown);

      editor.setEditable(true);
      caret(editor, 'end');
      attempt(editor);
      expect(unchanged(doc, before)).toBe(false);
    });
  }

  test('still shows what others change', () => {
    const doc = loaded(p('ab'));
    const editor = open(doc, false);
    fromServer(doc, (fragment) => fragment.delete(0, 1));
    fromServer(doc, (fragment) => fragment.insert(0, [new Yjs.XmlElement('horizontalRule')]));
    expect(editor.getJSON().content?.[0].type).toBe('horizontalRule');
  });

  test('takes nothing more of a composition that began before', () => {
    const doc = loaded(p('ab'));
    const editor = open(doc);
    caret(editor, 'end');
    editor.view.dom.dispatchEvent(new CompositionEvent('compositionstart'));
    editor.view.dispatch(editor.state.tr.insertText('k').setMeta('composition', 1));
    editor.setEditable(false);
    const before = written(doc);
    editor.view.dispatch(editor.state.tr.insertText('a').setMeta('composition', 1));
    editor.view.dom.dispatchEvent(new CompositionEvent('compositionend', { data: 'ka' }));
    expect(unchanged(doc, before)).toBe(true);
    expect(editor.getText()).toBe('abk');
  });

  test('takes nothing of a drag that began before, and a drop never does anything', () => {
    const doc = loaded(p('ab'));
    const editor = open(doc);
    const before = written(doc);
    const drop = () => {
      const dataTransfer = new DataTransfer();
      dataTransfer.setData('text/plain', 'dragged');
      const event = new DragEvent('drop', { bubbles: true, cancelable: true });
      // happy-dom drops the data of the constructor, and finds no position without a layout.
      Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
      editor.view.posAtCoords = () => ({ pos: 1, inside: 0 });
      editor.view.dom.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(drop()).toBe(true);
    editor.view.dom.dispatchEvent(new DragEvent('dragstart', { bubbles: true }));
    editor.setEditable(false);
    drop();
    expect(unchanged(doc, before)).toBe(true);
  });
});

test('a drop into another editor takes nothing out of the one the drag began in', async () => {
  const element = () => document.body.appendChild(document.createElement('div'));
  const doc = loaded(p('kept'));
  const from = open(doc, true, element());
  const into = open(loaded(p('ab')), false, element());
  from.commands.selectAll();
  const before = written(doc);
  from.view.dom.dispatchEvent(new DragEvent('dragstart', { bubbles: true }));
  into.view.dom.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true }));
  // Tiptap's paste rules would delete the selection 10 ms later.
  await new Promise((done) => setTimeout(done, 30));
  expect(unchanged(doc, before)).toBe(true);
  expect(from.getText()).toBe('kept');
});

describe('undo', () => {
  test('of an editor that is gone changes nothing', () => {
    const { doc, editor } = both();
    const manager = yUndoPluginKey.getState(editor.state)!.undoManager;
    editor.destroy();
    const before = written(doc);
    manager.undo();
    manager.redo();
    expect(unchanged(doc, before)).toBe(true);
  });

  const both = () => {
    const doc = loaded(p('start'), p('other'));
    const editor = open(doc);
    caret(editor, 6);
    type(editor, ' mine');
    fromServer(doc, (fragment) => {
      const run = (fragment.get(1) as Y.XmlElement).get(0) as Y.XmlText;
      run.insert(run.length, ' theirs');
    });
    return { doc, editor };
  };

  test('takes back only what this person changed', () => {
    const { doc, editor } = both();
    editor.commands.undo();
    editor.commands.undo();
    expect(shared(doc)).toBe('<paragraph>start</paragraph><paragraph>other theirs</paragraph>');
    editor.commands.redo();
    expect(shared(doc)).toBe('<paragraph>start mine</paragraph><paragraph>other theirs</paragraph>');
  });

  test('changes nothing while the editor may not be edited', () => {
    const { doc, editor } = both();
    editor.commands.undo();
    editor.commands.redo();
    editor.setEditable(false);
    const before = written(doc);
    const tries = () => {
      editor.commands.undo();
      editor.commands.redo();
      editor.commands.keyboardShortcut('Mod-z');
      editor.commands.keyboardShortcut('Shift-Mod-z');
      undo(editor.state);
      redo(editor.state);
      yUndoPluginKey.getState(editor.state)?.undoManager.undo();
      yUndoPluginKey.getState(editor.state)?.undoManager.redo();
    };
    tries();
    expect(unchanged(doc, before)).toBe(true);

    editor.setEditable(true);
    editor.commands.keyboardShortcut('Mod-z');
    expect(unchanged(doc, before)).toBe(false);
  });
});

test('every local change leaves the document with an origin that is not the server', () => {
  const doc = loaded(p('ab'));
  const origins: unknown[] = [];
  doc.on('update', (_update: Uint8Array, origin: unknown) => origins.push(origin));
  const editor = open(doc);
  caret(editor, 'end');
  type(editor, 'c');
  editor.commands.toggleBulletList();
  editor.commands.undo();
  pasteText(editor, 'd');
  expect(origins.length).toBeGreaterThan(2);
  expect(origins).not.toContain(SERVER_ORIGIN);
});

test('destroy removes every listener, and a later change from the server touches no DOM', () => {
  const doc = loaded(p('ab'));
  const listeners = () =>
    Object.fromEntries(
      [...(doc as unknown as { _observers: Map<string, Set<unknown>> })._observers].map(([name, set]) => [
        name,
        set.size,
      ]),
    );
  const fragment = doc.getXmlFragment('default') as unknown as { _dEH: { l: unknown[] } };
  const before = listeners();
  const element = document.body.appendChild(document.createElement('div'));
  const editor = createDocEditor({ doc, editable: true, element });
  const dom = editor.view.dom;
  caret(editor, 'end');
  type(editor, 'c');
  editor.destroy();

  expect(element.childNodes).toHaveLength(0);
  expect(listeners()).toEqual(before);
  expect(fragment._dEH.l).toHaveLength(0);
  const left = dom.innerHTML;
  const page = document.body.innerHTML;
  fromServer(doc, (root) => root.delete(0, 1));
  expect(dom.innerHTML).toBe(left);
  expect(document.body.innerHTML).toBe(page);
});
