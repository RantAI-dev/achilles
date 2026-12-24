// A composition is one undo step, however long the person thinks meanwhile.
import type { Editor } from '@tiptap/core';
import { afterAll, afterEach, beforeAll, expect, setSystemTime, test } from 'bun:test';
import type * as Y from 'yjs';
import { detachDom } from '../../../../../test/dom';
import { caret, compose, fromServer, openDom, p, shared, textNode, type } from './helpers';
import { closeAll, longParagraphs, watched } from './sized';

beforeAll(openDom);
afterAll(detachDom);
afterEach(() => {
  setSystemTime();
  closeAll();
});

/** Longer than typing holds together. */
const pause = () => void setSystemTime(Date.now() + 700);

test('a slow composition is one step, apart from what was typed right before it and after it', async () => {
  const { doc, editor, undoManager } = await watched([p('ab'), p('cd')]);
  const line = () => shared(doc).split('</paragraph>')[0].slice('<paragraph>'.length);
  editor.view.focus();
  caret(editor, 3);
  type(editor, 'x');
  await compose(editor, textNode(editor.view.dom, 'abx'), 3, ['に', 'にほ', 'にほん', '日本'], (step) => {
    if (step === 1) fromServer(doc, (root) => root.delete(1, 1));
    pause();
  });
  expect([line(), undoManager.captureTimeout]).toEqual(['abx日本', 500]);
  editor.commands.undo();
  expect(line()).toBe('abx');
  editor.commands.redo();
  expect(line()).toBe('abx日本');
  pause();
  caret(editor, 6);
  type(editor, 'y');
  const seen: string[] = [];
  while (undoManager.undoStack.length > 0 && editor.commands.undo()) seen.push(line());
  expect(seen).toEqual(['abx日本', 'abx', 'ab']);
});

const lines = (doc: Y.Doc) => shared(doc).replace(/<paragraph>/g, '').split('</paragraph>').slice(0, 2);
/** Each a composition of its own, as a Korean input method makes them. */
const syllable = (editor: Editor, line: string, steps: string[]) => compose(editor, textNode(editor.view.dom, line), line.length, steps);

test.each([
  ['are one step', () => {}, 'abx한', ['abx', 'ab']],
  ['are two with a pause between them', () => pause(), 'abx한', ['abx한', 'abx', 'ab']],
  ['are two with a letter between them', (editor) => type(editor, 'y'), 'abx한y', ['abx한y', 'abx', 'ab']],
] as [string, (editor: Editor) => void, string, string[]][])('quick compositions %s', async (_name, between, held, back) => {
  setSystemTime(new Date());
  const { doc, editor, undoManager } = await watched([p('ab'), p('cd')]);
  editor.view.focus();
  caret(editor, 3);
  type(editor, 'x');
  await syllable(editor, 'abx', ['ㅎ', '하', '한']);
  between(editor);
  await syllable(editor, held, ['ㄱ', '그', '글']);
  expect(lines(doc)[0]).toBe(`${held}글`);
  const seen: string[] = [];
  while (undoManager.undoStack.length > 0 && editor.commands.undo()) seen.push(lines(doc)[0]);
  expect(seen).toEqual(back);
});

test('quick compositions in two places are one step, as quick typing is', async () => {
  const made = async (write: (editor: Editor, line: string, letter: string) => unknown) => {
    setSystemTime(new Date());
    const { doc, editor } = await watched([p('ab'), p('cd')]);
    editor.view.focus();
    caret(editor, 3);
    await write(editor, 'ab', '한');
    caret(editor, 'end');
    await write(editor, 'cd', '글');
    const written = lines(doc);
    editor.commands.undo();
    return [written, lines(doc)];
  };
  const expected = [['ab한', 'cd글'], ['ab', 'cd']];
  expect(await made((editor, _line, letter) => type(editor, letter))).toEqual(expected);
  expect(await made((editor, line, letter) => syllable(editor, line, [letter]))).toEqual(expected);
});

test('a large deletion during a composition is still cut into steps that can be undone', async () => {
  const { doc, editor, undoManager, steps, refused } = await watched(longParagraphs(12));
  const before = shared(doc);
  const start = (name: string) => editor.view.dom.dispatchEvent(new CompositionEvent(name, { bubbles: true }));
  start('compositionstart');
  editor.commands.selectAll();
  editor.commands.deleteSelection();
  expect(undoManager.undoStack.length).toBeGreaterThan(1);
  start('compositionend');
  while (undoManager.undoStack.length > 0 && editor.commands.undo());
  expect([shared(doc) === before, steps.length, refused]).toEqual([true, 0, 0]);
});
