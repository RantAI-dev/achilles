// What a paste brings, and the limits that no change passes.
import '@testing-library/react';
import { beforeAll, describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import type { ParagraphData } from '../../model/__tests__/docOf';
import { MAX_PARAGRAPHS, MAX_UNITS, storedUnits } from '../bodyLimits';
import { allowed, benchOf, bodyIn, ctrl, deckOf, end, fromOther, open, openDom, pasteText, press, select, stored, type, unchanged, snapshot, words } from './bench';

beforeAll(openDom);

const refusing = (data: Parameters<typeof benchOf>[0]) => {
  const bench = benchOf(data);
  const refused: string[] = [];
  const text = open(bench, undefined, { onRefused: (why) => void refused.push(why) });
  return { ...bench, ...text, refused, body: bodyIn(bench.doc) };
};
const copied = ({ editor }: ReturnType<typeof refusing>): [string, string] => {
  editor.commands.selectAll();
  const { dom, text } = editor.view.serializeForClipboard(editor.state.selection.content());
  return [text, dom.innerHTML];
};

describe('paste', () => {
  test('of plain text gives a paragraph a line, like the one it is put in', () => {
    const list = { list: 'bullet', level: 2 };
    const { editor, body } = refusing(deckOf([{ attrs: list, content: ['ab'] }]));
    select(editor, 0, 1);
    pasteText(editor, 'one\r\ntwo\n\n\nthree', '<h1 style="color:red">one</h1>');
    expect(words(body)).toEqual(['aone', 'two', '', 'threeb']);
    expect(stored(body).map(({ attrs }) => attrs)).toEqual([list, list, list, list]);
    expect(allowed(body)).toBe(true);
  });

  test('of what was copied here keeps marks, attributes, breaks and slide numbers', () => {
    const source = [
      { attrs: { list: 'number', start: 2 }, content: [['a', { bold: { off: true }, link: { page: 'l' } }], { el: 'hardBreak' }, ['b', { color: { value: { c: 'accent1', tint: 5 } } }]] },
      { attrs: { align: 'right' }, content: [{ el: 'slideNumber' }] },
    ] as Parameters<typeof deckOf>[0];
    const from = refusing(deckOf(source));
    const { editor, body } = refusing(deckOf([{}]));
    pasteText(editor, ...copied(from));
    expect(stored(body)).toEqual(stored(from.body));
  });

  test('HTML of another page that names our marker brings no markup and no wrong value', () => {
    const { editor, body } = refusing(deckOf([{}]));
    pasteText(editor, 'x', '<div data-slide-text="paragraph" data-attrs=\'{"level":99,"align":"center"}\'>x<img src="y"></div>');
    expect(allowed(body)).toBe(true);
    expect(words(body)).toEqual(['x']);
  });
});

describe('a change past a limit is refused whole', () => {
  test('paragraphs', () => {
    const { editor, doc, refused, body } = refusing(deckOf([{ content: ['a'] }]));
    end(editor);
    const before = snapshot(doc);
    pasteText(editor, '\n'.repeat(MAX_PARAGRAPHS + 2));
    expect([refused, unchanged(doc, before)]).toEqual([['length'], true]);
    pasteText(editor, '\n'.repeat(MAX_PARAGRAPHS + 1));
    expect([refused.length, body.length]).toEqual([1, MAX_PARAGRAPHS]);
  });

  test('UTF-16 units', () => {
    const { editor, doc, refused } = refusing(deckOf([{}]));
    pasteText(editor, 'x'.repeat(MAX_UNITS - 1));
    const before = snapshot(doc);
    pasteText(editor, '\u{1F600}');
    expect([refused, unchanged(doc, before)]).toEqual([['length'], true]);
    type(editor, 'y');
    expect(refused.length).toBe(1);
    type(editor, 'z');
    expect(refused.length).toBe(2);
  });

  test('breaks, slide numbers and texts that lost their letters count too', () => {
    const more = [{ content: ['ab'] }, { content: ['a', { el: 'hardBreak' }, { el: 'slideNumber' }] }, { content: ['c'] }];
    const { editor, doc, refused, body } = refusing(deckOf([{ content: ['x'.repeat(MAX_UNITS - 7)] }, ...more]));
    fromOther(doc, (other) => (bodyIn(other).get(2) as Y.XmlElement).insert(3, [new Y.XmlText()]));
    expect(storedUnits(body)).toBe(MAX_UNITS);
    select(editor, 1, 0, 2);
    editor.commands.deleteSelection();
    expect([words(body)[1], storedUnits(body)]).toEqual(['', MAX_UNITS - 1]);
    select(editor, 0, 3);
    type(editor, 'y');
    type(editor, 'z');
    expect([refused, storedUnits(body)]).toEqual([['length'], MAX_UNITS]);
    // Letters that move leave a text without one behind.
    const { tr, doc: { content: { size } } } = editor.state;
    editor.view.dispatch(tr.delete(size - 2, size - 1).insertText('c', 1));
    expect([refused.length, storedUnits(body)]).toEqual([2, MAX_UNITS]);
  });

  test('the bytes of one change', () => {
    // Few units, but every one with marks of its own.
    const letter = (i: number) => [String(i % 10), { font: { value: `${i}`.padEnd(64, 'f') }, link: { href: `https://example.com/${'p'.repeat(1_000)}${i}` } }];
    const from = refusing(deckOf([{ content: Array.from({ length: 600 }, (_, i) => letter(i)) as never }]));
    const { editor, doc, refused } = refusing(deckOf([{}]));
    const before = snapshot(doc);
    pasteText(editor, ...copied(from));
    expect([refused, unchanged(doc, before)]).toEqual([['length'], true]);
  });

  test('a body that two people took past it can still be made shorter, and shows what they wrote', () => {
    const { editor, doc, refused, body } = refusing(deckOf([{ content: ['x'.repeat(MAX_UNITS)] }]));
    fromOther(doc, (other) => ((bodyIn(other).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, 'yy'));
    expect(editor.state.doc.textContent.length).toBe(MAX_UNITS + 2);
    select(editor, 0, 0, 1);
    editor.commands.deleteSelection();
    expect([refused, words(body)[0].length]).toEqual([[], MAX_UNITS + 1]);
  });
});

describe('a change writes at most 500 places of one paragraph', () => {
  /** Pieces of text that all look different from the ones beside them. */
  const pieces = (count: number, marks: object = {}) =>
    Array.from({ length: count }, (_, i) => ['ab', { size: { value: 1000 + (i % 2) * 100 }, ...marks }] as [string, Record<string, unknown>]);

  const changes: [string, (text: ReturnType<typeof refusing>) => void][] = [
    ['bold', (text) => text.commands.toggle('bold')],
    ['colour', (text) => text.commands.setColor({ c: 'accent1' })],
    ['clear formatting', (text) => text.commands.clearFormatting()],
  ];
  test.each(
    changes.flatMap(([name, change]) => [[name, 500, [], change], [name, 501, ['pieces'], change]] as [string, number, string[], typeof change][]),
  )('%s: 500 pass, 501 are refused whole (%i)', (_name, count, why, change) => {
    const text = refusing(deckOf([{ content: pieces(count) }]));
    const before = snapshot(text.doc);
    text.editor.commands.selectAll();
    change(text);
    expect([text.refused, unchanged(text.doc, before)]).toEqual([why, count === 501]);
  });

  test.each([
    ['300 in each of two paragraphs', [{ content: pieces(300) }, { content: pieces(300) }], []],
    ['300 on each side of a break', [{ content: [...pieces(300), { el: 'hardBreak' }, ...pieces(300)] }], ['pieces']],
    ['one of 501 is bold already', [{ content: [...pieces(500), ...pieces(1, { bold: {} })] }], []],
  ] as [string, ParagraphData[], string[]][])('bold: %s', (_name, body, why) => {
    const { editor, commands, refused } = refusing(deckOf(body));
    editor.commands.selectAll();
    commands.toggle('bold');
    expect(refused).toEqual(why);
  });

  test('two quick commands are two steps to undo, by a button or by a key', () => {
    const { editor, commands, refused, body, undo } = refusing(deckOf([{ content: pieces(400) }]));
    editor.commands.selectAll();
    const looks = () => { const { bold, italic } = stored(body)[0].runs[0][1] as Record<string, unknown>; return [!!bold, !!italic]; };
    commands.toggle('bold');
    ctrl(editor, 'i');
    expect([refused, looks(), undo.undoStack.length]).toEqual([[], [true, true], 2]);
    ctrl(editor, 'z');
    expect(looks()).toEqual([true, false]);
    ctrl(editor, 'z');
    expect(looks()).toEqual([false, false]);
  });

  test('a paragraph that is in the text twice is counted where it changes', () => {
    const { editor, commands, refused, body } = refusing(deckOf([{ content: ['a'] }, { content: ['b'.repeat(900)] }, { content: pieces(400) }]));
    const { doc } = editor.state;
    const at = doc.child(0).nodeSize + doc.child(1).nodeSize;
    editor.view.dispatch(editor.state.tr.insert(at, doc.child(0)));
    editor.commands.setTextSelection({ from: at + 1, to: editor.state.doc.content.size - 1 });
    commands.toggle('bold');
    expect([refused, stored(body).map(({ runs }) => !!(runs[0][1] as Record<string, unknown>).bold)]).toEqual([[], [false, false, true, true]]);
  });

  test('text is taken out, replaced and typed at one place, however many pieces it has', () => {
    const { editor, refused, body } = refusing(deckOf([{ content: ['x', ...pieces(600), 'z'] }, { content: ['last'] }]));
    select(editor, 0, 3);
    type(editor, 'y');
    select(editor, 0, 1, 1_202);
    type(editor, '-');
    expect([refused, words(body)]).toEqual([[], ['x-z', 'last']]);
  });

  // The letters that move are a place of their own.
  test.each([[499, []], [501, ['pieces']]] as [number, string[]][])('pieces that move into a text that stands there are places too (%i)', (count, why) => {
    const { editor, doc, refused } = refusing(deckOf([{ content: ['a'] }, { content: pieces(count) }]));
    const before = snapshot(doc);
    select(editor, 1);
    press(editor, 'Backspace');
    expect([refused, unchanged(doc, before)]).toEqual([why, count === 501]);
  });

  test.each([
    ['are not counted in a paragraph that never had a text', [], [], 501],
    ['are counted in a text that lost its letters', ['ab'], ['pieces'], 0],
  ] as [string, string[], string[], number][])('pasted pieces %s', (_name, content, why, runs) => {
    const { editor, refused, body } = refusing(deckOf([{ content: pieces(501) }, { content }]));
    select(editor, 0, 0, 1_002);
    const { dom, text } = editor.view.serializeForClipboard(editor.state.selection.content());
    select(editor, 1, 0, content.join('').length);
    if (content.length) editor.commands.deleteSelection();
    pasteText(editor, text, dom.innerHTML);
    expect([refused, stored(body)[1].runs.length]).toEqual([why, runs]);
  });
});
