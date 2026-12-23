// The commands and keys of the open text, read back from the shared document.
import '@testing-library/react';
import { beforeAll, describe, expect, test } from 'bun:test';
import type { DocData, ParagraphData } from '../../model/__tests__/docOf';
import type { OpenText } from '../openText';
import { allowed, benchOf, bodyIn, ctrl, deckOf, end, open, openDom, press, select, stored, type, words } from './bench';

beforeAll(openDom);

const item = (word: string, attrs: Record<string, unknown> = {}): ParagraphData => ({ attrs, content: word ? [word] : [] });
/** The body of a box whose level style is `style`. */
const styled = (body: ParagraphData[], ...style: Record<string, unknown>[]): DocData => deckOf(body, {}, { otherStyle: style });

function opened(data: DocData): OpenText & { attrs(): Record<string, unknown>[]; runs(at?: number): unknown[]; words(): string[]; signs(): (string | null)[] } {
  const bench = benchOf(data);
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
const SPACE = { indent: 285_750, hanging: 285_750 };
const NUMBERS = { indent: 342_900, hanging: 342_900 };

describe('marks', () => {
  test('go on and off, and are gone where nothing needs them', () => {
    const { editor, commands, runs } = opened(deckOf([item('one two')]));
    select(editor, 0, 0, 3);
    commands.toggle('bold');
    commands.toggle('strike');
    expect(runs()).toEqual([['one', { bold: {}, strike: {} }], [' two', {}]]);
    commands.toggle('bold');
    commands.toggle('strike');
    expect(runs()).toEqual([['one two', {}]]);
  });

  test('off against a level style is written, and on again is not', () => {
    const { editor, commands, runs } = opened(styled([item('word')], { bold: true }));
    select(editor, 0, 0, 4);
    commands.toggle('bold');
    expect(runs()).toEqual([['word', { bold: { off: true } }]]);
    commands.toggle('bold');
    expect(runs()).toEqual([['word', {}]]);
  });

  test('a selection that is bold in part becomes bold', () => {
    const { editor, commands, runs, state } = opened(deckOf([{ content: [['a', { bold: {} }], 'b'] }]));
    select(editor, 0, 0, 2);
    expect(state().bold).toBe(null);
    commands.toggle('bold');
    expect(runs()).toEqual([['ab', { bold: {} }]]);
    expect(state().bold).toBe(true);
  });

  test('without a selection they are for what is typed next', () => {
    const { editor, commands, runs, state } = opened(deckOf([item('a')]));
    end(editor);
    commands.toggle('italic');
    commands.setSize(2400);
    commands.setFont('+major');
    commands.setColor({ c: 'accent1' });
    expect(state()).toMatchObject({ italic: true, size: 2400, font: 'Georgia' });
    type(editor, 'b');
    expect(runs()).toEqual([['a', {}], ['b', { italic: {}, size: { value: 2400 }, font: { value: '+major' }, color: { value: { c: 'accent1' } } }]]);
  });

  test('the keys of a word processor', () => {
    const { editor, runs } = opened(deckOf([item('a')]));
    select(editor, 0, 0, 1);
    for (const key of ['b', 'i', 'u']) expect(ctrl(editor, key)).toBe(true);
    expect(runs()).toEqual([['a', { bold: {}, italic: {}, underline: {} }]]);
  });

  test('a value the server refuses is not written', () => {
    const { editor, commands, runs } = opened(deckOf([item('a')]));
    select(editor, 0, 0, 1);
    commands.setSize(50);
    commands.setLink({ href: 'javascript:alert(1)' });
    expect(runs()[0]).toEqual(['a', { underline: {}, color: { value: { c: 'hlink' } } }]);
  });
});

describe('links', () => {
  const LOOK = { underline: {}, color: { value: { c: 'hlink' } } };
  const link = { href: 'https://example.com/' };

  test('bring their look and take back only that', () => {
    const { editor, commands, runs, state } = opened(deckOf([{ content: [['one', { bold: {} }], ' two'] }]));
    select(editor, 0, 0, 3);
    commands.setLink(link);
    expect(runs()).toEqual([['one', { bold: {}, link, ...LOOK }], [' two', {}]]);
    select(editor, 0, 1);
    expect(state().link).toEqual(link);
    commands.removeLink();
    expect(runs()).toEqual([['one', { bold: {} }], [' two', {}]]);
  });

  test('keep the colour a person gave them', () => {
    const red = { value: { c: '#FF0000' } };
    const { editor, commands, runs } = opened(deckOf([{ content: [['one', { link, underline: {}, color: red }]] }]));
    select(editor, 0, 1);
    commands.setLink({ page: 'l' });
    expect(runs()).toEqual([['one', { link: { page: 'l' }, underline: {}, color: red }]]);
    commands.removeLink();
    expect(runs()).toEqual([['one', { color: red }]]);
  });

  test('without a selection the address is written, and words after it are plain', () => {
    const { editor, commands, runs } = opened(deckOf([item('')]));
    commands.setLink(link);
    type(editor, ' x');
    expect(runs()).toEqual([[link.href, { link, ...LOOK }], [' x', {}]]);
  });

  test('words typed at the end of a stored link are plain, inside it they are part of it', () => {
    const { editor, runs } = opened(deckOf([{ content: [['one', { link, ...LOOK }]] }]));
    end(editor);
    type(editor, 'x');
    select(editor, 0, 1);
    type(editor, 'y');
    expect(runs()).toEqual([['oyne', { link, ...LOOK }], ['x', {}]]);
  });
});

describe('paragraphs', () => {
  test('alignment and spacing, and clear formatting', () => {
    const { editor, commands, attrs, runs } = opened(deckOf([{ attrs: { list: 'bullet', level: 1, spaceBefore: 300 }, content: [['a', { bold: {}, size: { value: 900 } }]] }]));
    select(editor, 0, 0, 1);
    commands.setAlign('center');
    commands.setLineSpacing(150_000);
    expect(attrs()).toEqual([{ list: 'bullet', level: 1, spaceBefore: 300, align: 'center', lineSpacing: 150_000 }]);
    commands.clearFormatting();
    expect(attrs()).toEqual([{ list: 'bullet', level: 1 }]);
    expect(runs()).toEqual([['a', {}]]);
  });

  test('clear formatting leaves a link and its look', () => {
    const marks = { link: { page: 'l' }, underline: {}, color: { value: { c: 'hlink' } } };
    const { editor, commands, runs } = opened(deckOf([{ content: [['a', { ...marks, bold: {} }], ['b', { underline: {} }]] }]));
    select(editor, 0, 0, 2);
    commands.clearFormatting();
    expect(runs()).toEqual([['a', marks], ['b', {}]]);
  });
});

describe('lists', () => {
  test('a sign gets room, and goes with it', () => {
    const { commands, attrs, editor, signs } = opened(deckOf([item('a'), item('b')]));
    select(editor, 0, 0, 1, 1);
    commands.setList('bullet');
    expect(attrs()).toEqual([{ list: 'bullet', ...SPACE }, { list: 'bullet', ...SPACE }]);
    commands.setList('number');
    expect(attrs()).toEqual([{ list: 'number', ...NUMBERS }, { list: 'number', ...NUMBERS }]);
    expect(signs()).toEqual(['1.', '2.']);
    commands.setList('number');
    expect(attrs()).toEqual([{}, {}]);
  });

  test('a level style that gives a list and its room is not written again', () => {
    const { commands, attrs, editor } = opened(styled([item('a')], { list: 'bullet', indent: 300_000, hanging: 300_000 }));
    select(editor, 0);
    commands.setList('bullet');
    expect(attrs()).toEqual([{ list: 'none' }]);
    commands.setList('bullet');
    expect(attrs()).toEqual([{}]);
  });

  test('an indent that a person or a file set stays', () => {
    const own = { indent: 900_000, hanging: 100_000 };
    const { commands, attrs, editor } = opened(deckOf([item('a', { list: 'bullet', ...own })]));
    select(editor, 0);
    commands.setList('number');
    expect(attrs()).toEqual([{ list: 'number', ...own }]);
  });

  test('"start at" and the numbering stand on every paragraph of the list, and on no other', () => {
    const list = { list: 'number', ...NUMBERS };
    const { commands, attrs, editor, signs } = opened(
      deckOf([item('a', list), item('deep', { ...list, level: 1 }), item('b', list), item('between'), item('c', list)]),
    );
    select(editor, 2);
    commands.setStart(4);
    commands.setNumbering('a)');
    expect(attrs().map(({ start, numbering }) => [start, numbering])).toEqual([[4, 'a)'], [undefined, undefined], [4, 'a)'], [undefined, undefined], [undefined, undefined]]);
    expect(signs()).toEqual(['d)', '1.', 'e)', null, '1.']);
  });

  test('a paragraph that joins a list takes its numbering and start', () => {
    const { commands, attrs, editor, signs } = opened(deckOf([item('a', { list: 'number', start: 3, numbering: 'I.', ...NUMBERS }), item('b')]));
    select(editor, 1);
    commands.setList('number');
    expect(attrs()[1]).toEqual({ list: 'number', start: 3, numbering: 'I.', ...NUMBERS });
    expect(signs()).toEqual(['III.', 'IV.']);
  });

  test('Tab and Shift+Tab move the level in a list only', () => {
    const { attrs, editor } = opened(deckOf([item('a', { list: 'bullet', ...SPACE }), item('b')]));
    select(editor, 0);
    expect(press(editor, 'Tab')).toBe(true);
    expect(attrs()[0]).toEqual({ list: 'bullet', level: 1, indent: 285_750 + 457_200, hanging: 285_750 });
    expect(press(editor, 'Tab', { shiftKey: true })).toBe(true);
    expect(attrs()[0]).toEqual({ list: 'bullet', ...SPACE });
    expect(press(editor, 'Tab', { shiftKey: true })).toBe(true);
    expect(attrs()[0]).toEqual({ list: 'bullet', ...SPACE });
    select(editor, 1);
    expect(press(editor, 'Tab')).toBe(false);
  });

  test('no level is past the last', () => {
    const { commands, attrs, editor } = opened(deckOf([item('a', { level: 8 })]));
    select(editor, 0);
    commands.moveLevel(1);
    expect(attrs()).toEqual([{ level: 8 }]);
  });
});

describe('Enter and Backspace', () => {
  const list = { list: 'number', start: 3, numbering: 'a.', level: 1, align: 'right', spaceAfter: 100, ...NUMBERS };

  test('Enter copies all attributes and keeps the marks', () => {
    const { attrs, runs, editor, words, signs } = opened(deckOf([{ attrs: list, content: [['ab', { bold: {} }]] }]));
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
    const { attrs, editor, words } = opened(deckOf([item('a', { list: 'bullet', ...SPACE })]));
    end(editor);
    press(editor, 'Enter');
    press(editor, 'Enter');
    expect(words()).toEqual(['a', '']);
    expect(attrs()).toEqual([{ list: 'bullet', ...SPACE }, {}]);
    press(editor, 'Enter');
    expect(words()).toEqual(['a', '', '']);
  });

  test('Backspace at the start takes the sign, then the level', () => {
    const { attrs, editor } = opened(deckOf([item('a'), item('b', { list: 'bullet', level: 1, indent: 742_950, hanging: 285_750 })]));
    select(editor, 1);
    expect(press(editor, 'Backspace')).toBe(true);
    expect(attrs()[1]).toEqual({ level: 1 });
    expect(press(editor, 'Backspace')).toBe(true);
    expect(attrs()[1]).toEqual({});
    press(editor, 'Backspace');
    expect(attrs().length).toBe(1);
  });

  test('Backspace elsewhere is the browser\'s', () => {
    const { attrs, editor } = opened(deckOf([item('ab', { list: 'bullet' })]));
    select(editor, 0, 1);
    press(editor, 'Backspace');
    expect(attrs()).toEqual([{ list: 'bullet' }]);
  });

  test('Shift+Enter breaks the line within the paragraph', () => {
    const { editor, words } = opened(deckOf([item('ab')]));
    select(editor, 0, 1);
    press(editor, 'Enter', { shiftKey: true });
    type(editor, 'x');
    expect(words()).toEqual(['a|xb']);
  });
});
