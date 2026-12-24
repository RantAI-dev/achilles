// What the editor tests share. The preload gives a window only to `.tsx` DOM tests, so each file
// here attaches it itself.
import { getSchema, type Editor } from '@tiptap/core';
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import type { PmNode } from '../../../../../lib/docCodec';
import { SERVER_ORIGIN } from '../../../../../lib/docSync/types';
import { attachDom } from '../../../../../test/dom';
import { docExtensions } from '../extensions';

const schema = getSchema(docExtensions());

export function openDom(): void {
  attachDom();
  // happy-dom has no `Selection.modify`, which ProseMirror calls to place a caret.
  const selection = Object.getPrototypeOf(document.getSelection()) as { modify?: () => void };
  selection.modify ??= () => {};
}

export const text = (value: string, ...marks: PmNode['marks'] & object): PmNode => ({
  type: 'text',
  text: value,
  ...(marks.length > 0 ? { marks } : {}),
});
export const block = (type: string, content: PmNode[] = [], attrs?: Record<string, unknown>): PmNode => ({
  type,
  ...(attrs ? { attrs } : {}),
  ...(content.length > 0 ? { content } : {}),
});
export const p = (value = '') => block('paragraph', value ? [text(value)] : []);
export const cell = (value: string) => block('tableCell', [p(value)]);
export const row = (...cells: PmNode[]) => block('tableRow', cells);

/** A document as it arrives from the server: none of its items are this client's. */
export function loaded(...blocks: PmNode[]): Y.Doc {
  const source = new Y.Doc();
  prosemirrorJSONToYXmlFragment(schema, { type: 'doc', content: blocks }, source.getXmlFragment('default'));
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(source), SERVER_ORIGIN);
  return doc;
}

/** A change somebody else made, applied the way the session applies it. */
export function fromServer(doc: Y.Doc, change: (fragment: Y.XmlFragment) => void): void {
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
  const before = Y.encodeStateVector(other);
  other.transact(() => change(other.getXmlFragment('default')));
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(other, before), SERVER_ORIGIN);
}

/** State vector and delete set: what a test compares to say that nothing was written. */
export const written = (doc: Y.Doc) => Y.snapshot(doc);
export const unchanged = (doc: Y.Doc, before: Y.Snapshot) => Y.equalSnapshots(before, Y.snapshot(doc));

export const shared = (doc: Y.Doc): string => doc.getXmlFragment('default').toString();

/** Types as a keyboard does, so input rules see each character. */
export function type(editor: Editor, value: string): void {
  for (const char of value) {
    const { view } = editor;
    const { from, to } = view.state.selection;
    const insert = () => view.state.tr.insertText(char, from, to);
    if (!view.someProp('handleTextInput', (handle) => handle(view, from, to, char, insert))) view.dispatch(insert());
  }
}

export function caret(editor: Editor, position: number | 'end'): void {
  editor.commands.setTextSelection(position === 'end' ? editor.state.doc.content.size : position);
}

/** A click, a focus, a selection and a blur, none of which is a change. */
export function lookAround(editor: Editor): void {
  const { view } = editor;
  view.dom.dispatchEvent(new FocusEvent('focus'));
  view.someProp('handleClick', (handle) => {
    handle(view, 1, new MouseEvent('click'));
  });
  view.dom.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  view.dom.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  caret(editor, 1);
  caret(editor, 'end');
  editor.commands.selectAll();
  view.dom.dispatchEvent(new FocusEvent('blur'));
}

export function pasteText(editor: Editor, value: string, html?: string): void {
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', value);
  if (html) clipboardData.setData('text/html', html);
  editor.view.dom.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
}

export const wait = (time = 0) => new Promise((done) => setTimeout(done, time));

/** The browser's own part of a composition: it writes into the text node of the caret. */
export async function compose(editor: Editor, node: Text, at: number, steps: readonly string[], between: (step: number) => void = () => {}) {
  const { dom } = editor.view;
  let held = 0;
  dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
  for (const [i, value] of steps.entries()) {
    dom.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: value }));
    node.replaceData(at, held, value);
    held = value.length;
    document.getSelection()!.collapse(node, at + held);
    dom.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', data: value }));
    await wait(60);
    if (!editor.view.composing) throw new Error(`the composition ended at "${value}"`);
    between(i);
    await wait();
    // The browser drops a composition whose node is taken away.
    if (!dom.contains(node)) throw new Error(`the node of "${value}" was taken away`);
  }
  dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: steps.at(-1) }));
  await wait(60);
}

export const textNode = (root: Node, value: string): Text => {
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walk.nextNode(); node; node = walk.nextNode()) if (node.nodeValue === value) return node as Text;
  throw new Error(`no text node "${value}"`);
};
