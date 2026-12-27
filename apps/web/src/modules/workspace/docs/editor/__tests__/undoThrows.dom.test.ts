// Yjs can throw out of an undo when what the step belongs to was collected
// (https://github.com/yjs/yjs/issues/858). The step is lost then; the text and the editor are not.
import type { Editor } from '@tiptap/core';
import { yUndoPluginKey } from '@tiptap/y-tiptap';
import { afterAll, afterEach, beforeAll, expect, setSystemTime, test } from 'bun:test';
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

test('after an undo that throws the text stays, and typing, undo and redo go on', () => {
  let now = Date.now();
  const rest = () => setSystemTime(new Date((now += 2000)));
  rest();
  const doc = loaded(p('start'));
  const editor = createDocEditor({ doc, editable: true });
  editors.push(editor);
  const manager = yUndoPluginKey.getState(editor.state)!.undoManager;
  const write = (value: string) => {
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    type(editor, value);
    rest();
  };
  write(' one');
  write(' two');
  write(' three');

  // As the browser gives it to the editor. `commands.keyboardShortcut` would hold back what the editor does next.
  const press = (key: string) => {
    const event = new KeyboardEvent('keydown', { key, ctrlKey: true });
    return editor.view.someProp('handleKeyDown', (handle) => handle(editor.view, event));
  };
  const undo = manager.undo;
  // As Yjs does it: the step is off the stack, and its transaction is open.
  manager.undo = () => {
    manager.undoing = true;
    try {
      doc.transact(() => {
        manager.undoStack.pop();
        throw new TypeError('collected');
      }, manager);
    } finally {
      manager.undoing = false;
    }
    return null;
  };
  expect(() => press('z')).toThrow('collected');
  manager.undo = undo;
  rest();

  const text = () => [editor.getText(), shared(doc)];
  expect(text()).toEqual(['start one two three', '<paragraph>start one two three</paragraph>']);
  write(' four');
  expect(text()).toEqual(['start one two three four', '<paragraph>start one two three four</paragraph>']);
  press('z');
  expect(editor.getText()).toBe('start one two three');
  // The next one is the step before the lost one.
  press('z');
  expect(editor.getText()).toBe('start one three');
  press('y');
  press('y');
  expect(text()).toEqual(['start one two three four', '<paragraph>start one two three four</paragraph>']);
});
