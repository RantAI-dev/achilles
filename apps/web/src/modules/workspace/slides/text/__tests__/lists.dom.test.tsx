// The commands and keys of the open text, read back from the shared document.
import '@testing-library/react';
import { beforeAll, describe, expect, test } from 'bun:test';
import type { DocData, ParagraphData } from '../../model/__tests__/docOf';
import type { OpenText } from '../openText';
import { allowed, benchOf, bodyIn, ctrl, deckOf, end, open, openDom, press, select, stored, type, words } from './bench';

beforeAll(openDom);

type Attrs = Record<string, unknown>;
const item = (word: string, attrs: Attrs = {}): ParagraphData => ({ attrs, content: word ? [word] : [] });
const run = (word: string, marks: Attrs): ParagraphData => ({ content: [[word, marks]] });
/** The body of a box whose level style is `style`. */
const styled = (style: Attrs, ...body: ParagraphData[]): DocData => deckOf(body, {}, { otherStyle: [style] });
const SPACE = { indent: 285_750, hanging: 285_750 };
const NUMBERS = { indent: 342_900, hanging: 342_900 };
const BULLET = { list: 'bullet', ...SPACE };
const link = { href: 'https://example.com/' };
const LOOK = { underline: {}, color: { value: { c: 'hlink' } } };
const RED = { value: { c: '#FF0000' } };

function opened(data: DocData | ParagraphData[]) {
  const bench = benchOf(Array.isArray(data) ? deckOf(data) : data);
  const text = open(bench);
  const body = bodyIn(bench.doc);
  const checked = () => {
    expect(allowed(body)).toBe(true);
    return stored(body);
  };
  return {
    ...text,
    attrs: () => checked().map(({ attrs }) => attrs),
    runs: (at = 0) => checked()[at].runs,
    words: () => words(body),
    signs: () => [...text.editor.view.dom.querySelectorAll('[data-paragraph]')].map((block) => block.getAttribute('data-sign')),
  };
}
type Does = (commands: OpenText['commands'], text: ReturnType<typeof opened>) => void;

describe('marks and links on the first letters of a line', () => {
  test.each([
    ['go on', [item('one two')], 3, (c) => (c.toggle('bold'), c.toggle('strike')), [['one', { bold: {}, strike: {} }], [' two', {}]]],
    ['are gone where nothing needs them', [item('one two')], 3, (c) => (c.toggle('bold'), c.toggle('bold')), [['one two', {}]]],
    ['off against a level style is written', styled({ bold: true }, item('word')), 4, (c) => c.toggle('bold'), [['word', { bold: { off: true } }]]],
    ['on with a level style is not', styled({ bold: true }, run('word', { bold: { off: true } })), 4, (c) => c.toggle('bold'), [['word', {}]]],
    ['a selection that is bold in part becomes bold', [{ content: [['a', { bold: {} }], 'b'] }], 2, (c) => c.toggle('bold'), [['ab', { bold: {} }]]],
    ['the keys of a word processor', [item('a')], 1, (_, { editor }) => ['b', 'i', 'u'].forEach((key) => ctrl(editor, key)), [['a', { bold: {}, italic: {}, underline: {} }]]],
    ['a value the server refuses is not written', [item('a')], 1, (c) => (c.setSize(50), c.setLink({ href: 'javascript:alert(1)' })), [['a', LOOK]]],
    ['a link brings its look', [run('one', { bold: {} })], 3, (c) => c.setLink(link), [['one', { bold: {}, link, ...LOOK }]]],
    ['and takes back only that', [run('one', { bold: {}, link, ...LOOK })], 3, (c) => c.removeLink(), [['one', { bold: {} }]]],
    ['a link that goes elsewhere keeps its colour', [run('one', { link, underline: {}, color: RED })], 3, (c) => c.setLink({ page: 'l' }), [['one', { link: { page: 'l' }, underline: {}, color: RED }]]],
    ['and so does its text without it', [run('one', { link, underline: {}, color: RED })], 3, (c) => c.removeLink(), [['one', { color: RED }]]],
    ['clear formatting leaves a link and its look', [{ content: [['a', { link, ...LOOK, bold: {} }], ['b', { underline: {} }]] }], 2, (c) => c.clearFormatting(), [['a', { link, ...LOOK }], ['b', {}]]],
  ] as [string, DocData | ParagraphData[], number, Does, unknown[]][])('%s', (_name, data, to, does, runs) => {
    const text = opened(data);
    select(text.editor, 0, 0, to);
    does(text.commands, text);
    expect(text.runs()).toEqual(runs);
  });

  test('without a selection marks are for what is typed next', () => {
    const { editor, commands, runs, state } = opened([item('a')]);
    end(editor);
    commands.toggle('italic');
    commands.setSize(2400);
    commands.setFont('+major');
    commands.setColor({ c: 'accent1' });
    expect(state()).toMatchObject({ italic: true, bold: false, size: 2400, font: 'Georgia' });
    type(editor, 'b');
    expect(runs()).toEqual([['a', {}], ['b', { italic: {}, size: { value: 2400 }, font: { value: '+major' }, color: { value: { c: 'accent1' } } }]]);
  });

  test('without a selection the address is written, and words after it are plain', () => {
    const { editor, commands, runs } = opened([item('')]);
    commands.setLink(link);
    type(editor, ' x');
    expect(runs()).toEqual([[link.href, { link, ...LOOK }], [' x', {}]]);
  });

  test('words typed at the end of a stored link are plain, inside it they are part of it', () => {
    const { editor, commands, runs, state } = opened([run('one', { link, ...LOOK })]);
    end(editor);
    type(editor, 'x');
    select(editor, 0, 1);
    type(editor, 'y');
    expect(runs()).toEqual([['oyne', { link, ...LOOK }], ['x', {}]]);
    expect(state().link).toEqual(link);
    commands.removeLink();
    expect(runs()).toEqual([['oynex', {}]]);
  });

  test('the toolbar sees where the selection differs', () => {
    const { editor, state } = opened([{ content: [['a', { bold: {} }], 'b'] }]);
    select(editor, 0, 0, 2);
    expect(state()).toMatchObject({ bold: null, italic: false });
  });
});

describe('paragraphs and lists, with the caret in one of them', () => {
  const own = { indent: 900_000, hanging: 100_000 };
  const third = { list: 'number', start: 3, numbering: 'I.', ...NUMBERS };
  test.each([
    ['alignment and spacing', [item('a', { list: 'bullet', spaceBefore: 300 })], 0, (c) => (c.setAlign('center'), c.setLineSpacing(150_000)), [{ list: 'bullet', spaceBefore: 300, align: 'center', lineSpacing: 150_000 }]],
    ['clear formatting leaves list and level', [item('a', { list: 'bullet', level: 1, spaceBefore: 300, align: 'right' })], 0, (c) => c.clearFormatting(), [{ list: 'bullet', level: 1 }]],
    ['a sign gets room', [item('a')], 0, (c) => c.setList('bullet'), [BULLET]],
    ['another sign gets its own', [item('a', BULLET)], 0, (c) => c.setList('number'), [{ list: 'number', ...NUMBERS }]],
    ['the room goes with the sign', [item('a', BULLET)], 0, (c) => c.setList('bullet'), [{}]],
    ['an indent that a person or a file set stays', [item('a', { list: 'bullet', ...own })], 0, (c) => c.setList('number'), [{ list: 'number', ...own }]],
    ['against a level style with a list', styled({ list: 'bullet', ...own }, item('a')), 0, (c) => c.setList('bullet'), [{ list: 'none' }]],
    ['what the level style gives is not written', styled({ list: 'bullet', ...own }, item('a', { list: 'none' })), 0, (c) => c.setList('bullet'), [{}]],
    ['a paragraph that joins a list takes its numbering and start', [item('a', third), item('b')], 1, (c) => c.setList('number'), [third, third]],
    ['no level is past the last', [item('a', { level: 8 })], 0, (c) => c.moveLevel(1), [{ level: 8 }]],
  ] as [string, DocData | ParagraphData[], number, Does, Attrs[]][])('%s', (_name, data, at, does, attrs) => {
    const text = opened(data);
    select(text.editor, at);
    does(text.commands, text);
    expect(text.attrs()).toEqual(attrs);
  });

  test('"start at" and the numbering stand on every paragraph of the list, and on no other', () => {
    const list = { list: 'number', ...NUMBERS };
    const { commands, attrs, editor, signs } = opened([item('a', list), item('deep', { ...list, level: 1 }), item('b', list), item('between'), item('c', list)]);
    select(editor, 2);
    commands.setStart(4);
    commands.setNumbering('a)');
    expect(attrs().map(({ start, numbering }) => [start, numbering])).toEqual([[4, 'a)'], [undefined, undefined], [4, 'a)'], [undefined, undefined], [undefined, undefined]]);
    expect(signs()).toEqual(['d)', '1.', 'e)', null, '1.']);
  });

  test('Tab and Shift+Tab move the level in a list only', () => {
    const { attrs, editor } = opened([item('a', BULLET), item('b')]);
    select(editor, 0);
    expect(press(editor, 'Tab')).toBe(true);
    expect(attrs()[0]).toEqual({ list: 'bullet', level: 1, indent: 285_750 + 457_200, hanging: 285_750 });
    for (let i = 0; i < 2; i += 1) {
      expect(press(editor, 'Tab', { shiftKey: true })).toBe(true);
      expect(attrs()[0]).toEqual(BULLET);
    }
    select(editor, 1);
    expect(press(editor, 'Tab')).toBe(false);
  });
});

describe('Enter and Backspace', () => {
  const list = { list: 'number', start: 3, numbering: 'a.', level: 1, align: 'right', spaceAfter: 100, ...NUMBERS };

  test('Enter copies all attributes and keeps the marks', () => {
    const { attrs, runs, editor, words, signs } = opened([{ attrs: list, content: [['ab', { bold: {} }]] }]);
    select(editor, 0, 1);
    press(editor, 'Enter');
    end(editor);
    press(editor, 'Enter');
    type(editor, 'c');
    expect(words()).toEqual(['a', 'b', 'c']);
    expect(attrs()).toEqual([list, list, list]);
    expect(runs(2)).toEqual([['c', { bold: {} }]]);
    expect(signs()).toEqual(['c.', 'd.', 'e.']);
  });

  test('Enter on an empty item ends the list', () => {
    const { attrs, editor } = opened([item('a', BULLET)]);
    end(editor);
    press(editor, 'Enter');
    press(editor, 'Enter');
    expect(attrs()).toEqual([BULLET, {}]);
    press(editor, 'Enter');
    expect(attrs()).toEqual([BULLET, {}, {}]);
  });

  test('Backspace at the start takes the sign, then the level, then the paragraph; elsewhere it is the browser\'s', () => {
    const { attrs, editor } = opened([item('a'), item('b', { list: 'bullet', level: 1, indent: 742_950, hanging: 285_750 })]);
    end(editor);
    press(editor, 'Backspace');
    expect(attrs()[1].list).toBe('bullet');
    select(editor, 1);
    for (const left of [[{}, { level: 1 }], [{}, {}], [{}]]) {
      press(editor, 'Backspace');
      expect(attrs()).toEqual(left);
    }
  });

  test('Shift+Enter breaks the line within the paragraph', () => {
    const { editor, words } = opened([item('ab')]);
    select(editor, 0, 1);
    press(editor, 'Enter', { shiftKey: true });
    type(editor, 'x');
    expect(words()).toEqual(['a|xb']);
  });
});
