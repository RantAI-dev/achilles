// What a part of the editor may rely on when it adds plugins of its own.
import { Extension, type Editor } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import type { EditorProps } from '@tiptap/pm/view';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import type * as Y from 'yjs';
import type { PmNode } from '../../../../../lib/docCodec';
import { detachDom } from '../../../../../test/dom';
import { createDocEditor } from '../docEditor';
import { block, caret, loaded, openDom, p, pasteText, unchanged, written } from './helpers';

const editors: Editor[] = [];

beforeAll(openDom);
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  document.body.innerHTML = '';
});
afterAll(detachDom);

const part = (plugin: () => Plugin) => Extension.create({ name: 'part', addProseMirrorPlugins: () => [plugin()] });
const withProps = (props: EditorProps) => part(() => new Plugin({ props }));

function open(extension: Extension, ...blocks: PmNode[]) {
  const doc: Y.Doc = loaded(...(blocks.length > 0 ? blocks : [p()]));
  const editor = createDocEditor({ doc, editable: true, extensions: [extension] });
  editors.push(editor);
  return { doc, editor };
}

function drop(editor: Editor): DragEvent {
  // happy-dom has no layout, so no position is found under the pointer.
  editor.view.posAtCoords = () => ({ pos: 1, inside: -1 });
  const dataTransfer = new DataTransfer();
  dataTransfer.setData('text/plain', 'dropped');
  const event = new DragEvent('drop', { bubbles: true, cancelable: true });
  // happy-dom drops the `dataTransfer` it is given.
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
  editor.view.dom.dispatchEvent(event);
  return event;
}

describe('an added part', () => {
  test('sees a paste and a drop before the editor does', () => {
    const seen: string[] = [];
    let taken = false;
    const { editor } = open(
      withProps({
        handlePaste: () => (seen.push('paste'), taken),
        handleDrop: () => (seen.push('drop'), false),
      }),
    );
    pasteText(editor, 'left to the editor');
    taken = true;
    pasteText(editor, 'taken by the part');
    expect(editor.getJSON().content).toEqual([p('left to the editor')]);

    expect(drop(editor).defaultPrevented).toBe(true);
    expect(editor.getJSON().content).toEqual([p('left to the editor')]);
    expect(seen).toEqual(['paste', 'paste', 'drop']);
  });

  test('draws an image with its own node view', () => {
    const { editor } = open(
      withProps({
        nodeViews: {
          image: () => {
            const dom = document.createElement('figure');
            dom.dataset.part = 'image';
            return { dom };
          },
        },
      }),
      block('image', [], { src: '/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90' }),
      p('after'),
    );
    expect(editor.view.dom.querySelector('figure[data-part="image"]')).not.toBeNull();
    expect(editor.view.dom.querySelector('[data-doc-image]')).toBeNull();
  });

  test('starts after the binding, so it can read it', () => {
    let bound = false;
    open(
      part(
        () =>
          new Plugin({
            state: {
              init: (_config, state) => {
                bound = ySyncPluginKey.getState(state) !== undefined;
                return null;
              },
              apply: (_tr, value) => value,
            },
          }),
      ),
    );
    expect(bound).toBe(true);
  });

  test('changes the document only as the editor itself may', () => {
    const { doc, editor } = open(
      part(
        () =>
          new Plugin({
            appendTransaction: (_trs, _old, state) =>
              state.doc.textContent.includes('!') ? null : state.tr.insertText('!', 1),
          }),
      ),
      p('text'),
    );
    const before = written(doc);
    caret(editor, 3);
    editor.commands.selectAll();
    expect(unchanged(doc, before)).toBe(true);
    expect(editor.getText()).toBe('text');
  });
});
