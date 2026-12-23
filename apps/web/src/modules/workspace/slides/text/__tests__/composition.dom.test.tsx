// A text that is being composed: what arrives meanwhile breaks and doubles nothing.
import '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { beforeAll, describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { benchOf, bodyIn, deckOf, end, fromOther, open, openDom, press, select, stored, words } from './bench';

beforeAll(openDom);

const wait = (time = 0) => new Promise((done) => setTimeout(done, time));

/** The browser's own part of a composition: it writes into the text node of the caret. */
async function compose(editor: Editor, node: Text, at: number, steps: readonly string[], between: (step: number) => void) {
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
    expect(editor.view.composing).toBe(true);
    between(i);
    await wait();
    // The browser drops a composition whose node is taken away.
    expect(dom.contains(node)).toBe(true);
  }
  dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: steps.at(-1) }));
  await wait(60);
}

const textNode = (root: Node, value: string): Text => {
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walk.nextNode(); node; node = walk.nextNode()) if (node.nodeValue === value) return node as Text;
  throw new Error(`no text node "${value}"`);
};

const opened = (content = 'ab') => {
  const bench = benchOf(deckOf([{ content: [content] }, { content: ['cd'] }]));
  const text = open(bench);
  text.editor.view.focus();
  end(text.editor, 0);
  return { bench, ...text, body: () => words(bodyIn(bench.doc)) };
};
const stringIn = (doc: Y.Doc, at = 0) => (bodyIn(doc).get(at) as Y.XmlElement).get(0) as Y.XmlText;

describe('while a text is composed', () => {
  test('alone it is written once', async () => {
    const { editor, body } = opened();
    await compose(editor, textNode(editor.view.dom, 'ab'), 2, ['n', 'ni', '\u4f60'], () => {});
    expect(body()).toEqual(['ab\u4f60', 'cd']);
    expect(editor.state.doc.textContent).toBe('ab\u4f60cd');
  });

  test('another writes in the next paragraph', async () => {
    const { bench, editor, body } = opened();
    await compose(editor, textNode(editor.view.dom, 'ab'), 2, ['n', 'ni', '\u4f60'], () => fromOther(bench.doc, (doc) => stringIn(doc, 1).insert(0, '!')));
    expect(body()).toEqual(['ab\u4f60', '!!!cd']);
    expect(editor.state.doc.textContent).toBe('ab\u4f60!!!cd');
  });

  test('another sets the alignment of the same paragraph, and the theme changes', async () => {
    const { bench, editor, body } = opened();
    await compose(editor, textNode(editor.view.dom, 'ab'), 2, ['n', 'ni', '\u4f60'], (step) =>
      fromOther(bench.doc, (doc) => {
        (bodyIn(doc).get(0) as Y.XmlElement).setAttribute('align', step % 2 ? 'left' : 'right');
        (doc.getMap('pages').get('m') as Y.Map<unknown>).set('otherStyle', [{ size: 1000 + step }]);
      }),
    );
    expect(body()).toEqual(['ab\u4f60', 'cd']);
    expect(editor.view.dom.querySelector<HTMLElement>('[data-paragraph]')!.style.textAlign).toBe('right');
  });

  test('another writes in the same paragraph, before and after', async () => {
    const { bench, editor, body } = opened();
    await compose(editor, textNode(editor.view.dom, 'ab'), 2, ['n', 'ni', '\u4f60'], (step) => fromOther(bench.doc, (doc) => stringIn(doc).insert(step === 1 ? stringIn(doc).length : 0, 'X')));
    expect(body()).toEqual(['XXab\u4f60X', 'cd']);
    expect(editor.state.doc.textContent).toBe('XXab\u4f60Xcd');
  });

  test('another makes a part of the line bold: the composed letters do not take it', async () => {
    const { bench, editor } = opened('one two');
    select(editor, 0, 4);
    await compose(editor, textNode(editor.view.dom, 'one two'), 4, ['n', 'ni', '\u4f60'], (step) => {
      if (step === 1) fromOther(bench.doc, (doc) => stringIn(doc).format(0, 3, { bold: {} }));
    });
    expect(stored(bodyIn(bench.doc))[0].runs).toEqual([['one', { bold: {} }], [' \u4f60two', {}]]);
  });

  test('no key is taken', async () => {
    let closed = 0;
    const bench = benchOf(deckOf([{ attrs: { list: 'bullet' }, content: ['ab'] }]));
    const { editor } = open(bench, undefined, { onEscape: () => void (closed += 1) });
    editor.view.focus();
    select(editor, 0, 0);
    editor.view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    for (const key of ['Enter', 'Escape', 'Tab', 'Backspace']) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, isComposing: true });
      editor.view.dom.dispatchEvent(event);
      expect([key, event.defaultPrevented]).toEqual([key, false]);
    }
    expect([closed, words(bodyIn(bench.doc))]).toEqual([0, ['ab']]);
    editor.view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    expect(press(editor, 'Escape')).toBe(true);
  });
});
