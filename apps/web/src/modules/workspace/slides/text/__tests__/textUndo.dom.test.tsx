// The deck has one undo for all its boxes, and the open text writes into it without one of its own.
import '@testing-library/react';
import { beforeAll, describe, expect, test } from 'bun:test';
import type * as Y from 'yjs';
import type { BodyPlace } from '../../model/deckModel';
import type { ParagraphData } from '../../model/__tests__/docOf';
import { followTextSteps, putCaret, type TextStep } from '../textSteps';
import { BOX, benchOf, bodyIn, ctrl, deckOf, elementsOf, end, fromOther, open, openDom, press, SCREEN, select, snapshot, type, unchanged, words } from './bench';

beforeAll(openDom);

const followed = (body?: ParagraphData[]) => {
  const bench = benchOf(deckOf(body));
  const steps: TextStep[] = [];
  followTextSteps(bench.undo, (step) => void steps.push(step));
  const move = (x: number) => bench.doc.transact(() => elementsOf(bench.doc).get('a')!.set('frame', [x, 2, 3, 4]), SCREEN);
  return { ...bench, steps, move, x: () => (elementsOf(bench.doc).get('a')!.get('frame') as number[])[0], body: () => words(bodyIn(bench.doc)), bench };
};

describe('opening writes nothing', () => {
  test.each([
    ['one empty paragraph', [{}]],
    ['no paragraph', []],
    ['everything a body may hold', [
      { attrs: { list: 'number', start: 2, numbering: 'I.', level: 8 }, content: [['a', { bold: { off: true }, link: { href: '#x' } }], { el: 'hardBreak' }, { el: 'slideNumber' }] },
      { attrs: { align: 'justify', bullet: '\u2013' }, content: [['b', { bold: { off: false }, color: { value: { c: 'tx1', shade: 5 } } }]] },
    ]],
  ] as [string, ParagraphData[]][])('%s', (_name, body) => {
    for (const editable of [true, false]) {
      const bench = benchOf(deckOf(body));
      const before = snapshot(bench.doc);
      const text = open(bench, BOX, { editable });
      text.editor.commands.focus();
      end(text.editor);
      text.editor.commands.selectAll();
      expect(text.state()).toMatchObject({ editable, unknown: false });
      text.close();
      expect(unchanged(bench.doc, before)).toBe(true);
      expect(bench.undo.undoStack.length).toBe(0);
    }
  });

  test.each([
    ['a paragraph attribute', (body: Y.XmlFragment) => (body.get(0) as Y.XmlElement).setAttribute('later', '1')],
    ['a mark', (body: Y.XmlFragment) => ((body.get(0) as Y.XmlElement).get(0) as Y.XmlText).format(0, 1, { glow: {} })],
    ['a key of a mark', (body: Y.XmlFragment) => ((body.get(0) as Y.XmlElement).get(0) as Y.XmlText).format(0, 1, { bold: { by: 1 } })],
    ['an element', (body: Y.XmlFragment) => {
      const other = (body.get(0) as Y.XmlElement).clone() as Y.XmlElement;
      Object.assign(other, { nodeName: 'quote' });
      body.push([other]);
    }],
  ] as [string, (body: Y.XmlFragment) => void][])('%s that nobody here knows makes the text read-only, before and while it is open', (_name, add) => {
    const bench = benchOf(deckOf([{ content: ['ab'] }, { content: ['cd'] }]));
    const early = open(bench);
    expect(early.state()).toMatchObject({ editable: true, unknown: false });
    fromOther(bench.doc, (doc) => add(bodyIn(doc)));
    const before = snapshot(bench.doc);
    const late = open(bench);
    for (const { state, commands, editor } of [early, late]) {
      expect(state()).toMatchObject({ editable: false, unknown: true });
      expect([editor.isEditable, commands.toggle('bold')]).toEqual([false, false]);
      expect(editor.view.dom.getAttribute('contenteditable')).toBe('false');
    }
    late.close();
    early.close();
    expect(unchanged(bench.doc, before)).toBe(true);
  });
});

describe('undo', () => {
  test('takes back the text, then the move before it, also after the text closed', () => {
    const { bench, move, x, body, model, steps } = followed([{ content: ['a'] }]);
    move(9);
    const text = open(bench);
    end(text.editor);
    type(text.editor, 'bc');
    text.close();
    move(10);
    model.history.undo();
    expect([x(), body(), steps]).toEqual([9, ['abc'], []]);
    model.history.undo();
    expect([x(), body(), steps.length]).toEqual([9, ['a'], 1]);
    model.history.undo();
    expect([x(), body()]).toEqual([1, ['a']]);
    for (let i = 0; i < 3; i += 1) model.history.redo();
    expect([x(), body()]).toEqual([10, ['abc']]);
  });

  test('tells which body to open and where its caret was', () => {
    const { bench, model, steps } = followed([{ content: ['hello'] }]);
    const text = open(bench);
    select(text.editor, 0, 2);
    type(text.editor, 'xx');
    text.close();
    model.history.undo();
    expect(steps.map(({ place }) => place)).toEqual([BOX]);
    const again = open(bench, steps[0].place);
    expect(putCaret(again.editor.view, steps[0].caret!)).toBe(true);
    expect(again.editor.state.selection.from).toBe(3);
    again.close();
    model.history.redo();
    expect(steps.length).toBe(2);
    expect(steps[1].place).toEqual(BOX);
  });

  test('of another box does not move the caret of this one, and says where it was', () => {
    const other: BodyPlace = { page: 's', element: 'b' };
    const { bench, model, steps } = followed([{ content: ['hello'] }]);
    const first = open(bench, other);
    type(first.editor, 'z');
    first.close();
    const text = open(bench);
    select(text.editor, 0, 4);
    model.history.undo();
    expect(steps.map(({ place }) => place)).toEqual([other]);
    expect(text.editor.state.selection.from).toBe(5);
  });

  test('by its keys, with the caret back in the open text', () => {
    const { bench, body, steps } = followed([{ content: ['hello world'] }]);
    const { editor } = open(bench);
    select(editor, 0, 5);
    type(editor, '!');
    select(editor, 0, 0);
    expect(ctrl(editor, 'z')).toBe(true);
    expect([body(), editor.state.selection.from]).toEqual([['hello world'], 6]);
    expect(ctrl(editor, 'z', true)).toBe(true);
    expect(body()).toEqual(['hello! world']);
    ctrl(editor, 'z');
    expect(ctrl(editor, 'y')).toBe(true);
    expect(body()).toEqual(['hello! world']);
    expect(steps).toEqual([]);
  });

  test('takes back a repaired value with the change that brought it', () => {
    const { bench, body } = followed([{ content: ['a'] }]);
    const text = open(bench);
    select(text.editor, 0, 0, 1);
    text.commands.setSize(1);
    expect(bench.undo.undoStack.length).toBe(0);
    type(text.editor, 'b');
    ctrl(text.editor, 'z');
    expect(body()).toEqual(['a']);
  });

  test('a viewer takes nothing back', () => {
    const { bench, move, x } = followed();
    move(9);
    const { editor } = open(bench, BOX, { editable: false });
    ctrl(editor, 'z');
    expect(x()).toBe(9);
  });

  test('Escape asks to close', () => {
    let asked = 0;
    const { editor } = open(followed().bench, BOX, { onEscape: () => void (asked += 1) });
    expect([press(editor, 'Escape'), asked]).toEqual([true, 1]);
  });
});
