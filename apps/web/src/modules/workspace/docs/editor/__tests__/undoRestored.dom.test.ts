// Undo of text that an earlier undo brought back. Yjs 13.6.33 fails both cases without the patch in
// `apps/web/patches`.
import type { Editor } from '@tiptap/core';
import { afterAll, afterEach, beforeAll, expect, setSystemTime, test } from 'bun:test';
import * as Y from 'yjs';
import { detachDom } from '../../../../../test/dom';
import { createDocEditor } from '../docEditor';
import { loaded, openDom, p, shared, type } from './helpers';

const editors: Editor[] = [];
beforeAll(openDom);
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  setSystemTime();
});
afterAll(detachDom);

const read = (doc: Y.Doc) => shared(doc).replace(/<\/paragraph><paragraph>/g, '|').replace(/<\/?paragraph>/g, '');

/** One person at the keyboard, who rests after each act, so that each is a step of its own. */
function open(...paragraphs: string[]) {
  let now = Date.now();
  const wait = (ms: number) => setSystemTime(new Date((now += ms)));
  wait(2000);
  const doc = loaded(...paragraphs.map(p));
  const editor = createDocEditor({ doc, editable: true });
  editors.push(editor);
  const select = (paragraph: number, from: number, to = from) => {
    let start = 1;
    for (let i = 0; i < paragraph; i++) start += editor.state.doc.child(i).nodeSize;
    editor.commands.setTextSelection({ from: start + from, to: start + to });
  };
  const press = (key: string) => {
    editor.commands.keyboardShortcut(key);
    wait(2000);
  };
  return {
    replace(paragraph: number, from: number, to: number, by: string) {
      select(paragraph, from, to);
      type(editor, by);
      wait(2000);
    },
    remove(paragraph: number, from: number, to: number) {
      select(paragraph, from, to);
      press('Backspace');
    },
    enter(paragraph: number, at: number) {
      select(paragraph, at);
      press('Enter');
    },
    joinToPrevious(paragraph: number) {
      select(paragraph, 0);
      press('Backspace');
    },
    undo: () => press('Mod-z'),
    mine: () => read(doc),
    /** What somebody reads who loads the document now. */
    theirs() {
      const copy = new Y.Doc();
      Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
      return read(copy);
    },
  };
}

test('undo brings back every letter after two replacements in the same place', () => {
  const doc = open('abcdef');
  doc.replace(0, 1, 4, 'AB');
  expect(doc.mine()).toBe('aABef');
  doc.remove(0, 3, 5);
  doc.undo();
  doc.replace(0, 2, 4, 'C');
  expect(doc.mine()).toBe('aACf');
  doc.undo();
  expect(doc.mine()).toBe('aABef');
  doc.undo();
  expect(doc.mine()).toBe('abcdef');
});

test('after Enter and Backspace were undone everybody reads the same text', () => {
  const doc = open('abcdef', 'ghijk');
  doc.enter(1, 1);
  doc.undo();
  doc.enter(1, 4);
  expect(doc.mine()).toBe('abcdef|ghij|k');
  doc.undo();
  doc.joinToPrevious(1);
  expect(doc.mine()).toBe('abcdefghijk');
  doc.undo();
  expect(doc.mine()).toBe('abcdef|ghijk');
  expect(doc.theirs()).toBe('abcdef|ghijk');
});
