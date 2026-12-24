// A composition is one undo step, however long the person thinks meanwhile.
import { afterEach, beforeAll, expect, setSystemTime, test } from 'bun:test';
import { caret, compose, fromServer, openDom, p, shared, textNode, type } from './helpers';
import { closeAll, longParagraphs, watched } from './sized';

beforeAll(openDom);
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
