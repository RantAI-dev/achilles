// The carets of others in the open body, and what this editor tells of its own.
import '@testing-library/react';
import { beforeAll, describe, expect, test } from 'bun:test';
import type { CaretJson } from '../openText';
import { BOX, benchOf, deckOf, open, openDom, select, type } from './bench';

beforeAll(openDom);

const ELSEWHERE = { page: 's', element: 'b' };
function two() {
  const deck = deckOf([{ content: ['hello world'] }], { ph: ['title', 0] });
  (deck.pages.s.elements as Record<string, { body?: unknown }>).b.body = [{ content: ['other words'] }];
  return benchOf(deck);
}
/** What an editor on the same body tells when its selection is `from` to `to`. */
function told(bench = two(), place = BOX, from = 0, to = from): CaretJson {
  let last: CaretJson | null = null;
  const text = open(bench, place, { onCaret: (caret) => void (last = caret ?? last) });
  text.editor.view.focus();
  select(text.editor, 0, from, to);
  text.close();
  expect(last === null).toBe(false);
  return last!;
}
const peer = (caret: unknown, connId = 'c') => ({ connId, userId: 'u', name: 'Rani', caret });
const carets = (root: Element) => [...root.querySelectorAll('[data-doc-caret]')].map((caret) => caret.previousSibling?.textContent ?? '');

describe('carets of others', () => {
  test('stand where they are, over the text and not in it', () => {
    const bench = two();
    const caret = told(bench, BOX, 2, 5);
    const text = open(bench);
    text.setPeers([peer(caret)]);
    const { dom } = text.editor.view;
    expect(dom.querySelector('[data-flag]')!.textContent).toBe('Rani');
    expect(dom.querySelector('[data-doc-selection]')!.textContent).toBe('llo');
    expect(text.editor.state.doc.textContent).toBe('hello world');
    select(text.editor, 0, 0);
    type(text.editor, 'x');
    expect(dom.querySelector('[data-doc-selection]')!.textContent).toBe('llo');
    text.setPeers([]);
    expect(carets(dom)).toEqual([]);
  });

  test.each([
    ['nothing', undefined], ['text', 'x'], ['no head', { anchor: {} }], ['a strange key', { anchor: { a: 1 }, head: { a: 1 } }],
    ['an item nobody has', { anchor: { item: { client: 9, clock: 9 }, assoc: 0 }, head: { item: { client: 9, clock: 9 }, assoc: 0 } }],
    ['a root by name', { anchor: { tname: 'default', assoc: 0 }, head: { tname: 'default', assoc: 0 } }],
    ['one of another body', ELSEWHERE],
  ])('what is no caret here is passed over: %s', (_name, given) => {
    const bench = two();
    const caret = given === ELSEWHERE ? told(bench, ELSEWHERE, 2, 5) : given;
    const roots = [...bench.doc.share.keys()];
    const text = open(bench);
    text.setPeers([peer(caret), peer(told(bench), 'good')]);
    expect(text.editor.view.dom.querySelectorAll('[data-doc-caret]').length).toBe(1);
    expect([...bench.doc.share.keys()]).toEqual(roots);
  });
});

describe('the caret of this person', () => {
  test('is told as plain data while the text has the focus, once for each place, and taken back at the end', () => {
    const seen: (CaretJson | null)[] = [];
    const text = open(two(), BOX, { onCaret: (caret) => void seen.push(caret) });
    select(text.editor, 0, 3);
    expect(seen).toEqual([]);
    text.editor.view.focus();
    text.editor.view.dom.dispatchEvent(new FocusEvent('focus'));
    for (const [at, times] of [[3, 1], [4, 2]]) {
      select(text.editor, 0, at);
      expect(seen.length).toBe(times);
    }
    expect(JSON.parse(JSON.stringify(seen.at(-1)))).toStrictEqual(seen.at(-1));
    text.close();
    expect(seen.at(-1)).toBe(null);
  });
});
