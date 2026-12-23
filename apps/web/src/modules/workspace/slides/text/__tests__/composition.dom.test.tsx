// A text that is being composed: what arrives meanwhile breaks and doubles nothing.
import '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { beforeAll, describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { MAX_UNITS } from '../bodyLimits';
import { benchOf, bodyIn, deckOf, end, fromOther, open, openDom, press, select, stored, type, words } from './bench';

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
  test.each([
    ['alone', () => {}, ['ab\u4f60', 'cd']],
    ['another writes in the next paragraph', (doc) => stringIn(doc, 1).insert(0, '!'), ['ab\u4f60', '!!!cd']],
    ['another writes in the same one, before and after', (doc, step) => stringIn(doc).insert(step === 1 ? stringIn(doc).length : 0, 'X'), ['XXab\u4f60X', 'cd']],
    ['another aligns it, and the theme changes', (doc, step) => {
      (bodyIn(doc).get(0) as Y.XmlElement).setAttribute('align', step % 2 ? 'left' : 'right');
      (doc.getMap('pages').get('m') as Y.Map<unknown>).set('otherStyle', [{ size: 1000 + step }]);
    }, ['ab\u4f60', 'cd']],
  ] as [string, (doc: Y.Doc, step: number) => void, string[]][])('it is written once: %s', async (_name, change, left) => {
    const { bench, editor, body } = opened();
    await compose(editor, textNode(editor.view.dom, 'ab'), 2, ['n', 'ni', '\u4f60'], (step) => fromOther(bench.doc, (doc) => change(doc, step)));
    expect(body()).toEqual(left);
    expect(editor.state.doc.textContent).toBe(left.join(''));
  });

  test('another makes a part of the line bold: the composed letters do not take it', async () => {
    const { bench, editor } = opened('one two');
    select(editor, 0, 4);
    await compose(editor, textNode(editor.view.dom, 'one two'), 4, ['n', 'ni', '\u4f60'], (step) => {
      if (step === 1) fromOther(bench.doc, (doc) => stringIn(doc).format(0, 3, { bold: {} }));
    });
    expect(stored(bodyIn(bench.doc))[0].runs).toEqual([['one', { bold: {} }], [' \u4f60two', {}]]);
  });

  test('what a full body refuses is not left on the screen, and typing goes on', async () => {
    let refused = 0;
    const bench = benchOf(deckOf([{ content: ['x'.repeat(MAX_UNITS - 2)] }, { content: ['ab'] }]));
    const { editor } = open(bench, undefined, { onRefused: () => void (refused += 1) });
    editor.view.focus();
    end(editor);
    const { dom } = editor.view;
    const node = textNode(dom, 'ab');
    dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    node.appendData('n');
    document.getSelection()!.collapse(node, 3);
    dom.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', data: 'n' }));
    await wait(60);
    dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'n' }));
    await wait(60);
    expect([refused > 0, words(bodyIn(bench.doc))[1], dom.lastElementChild!.textContent]).toEqual([true, 'ab', 'ab']);
    select(editor, 1, 0, 1);
    type(editor, 'c');
    expect([words(bodyIn(bench.doc))[1], dom.lastElementChild!.textContent]).toEqual(['cb', 'cb']);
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
