// The open text and the stage give the same markup and the same styles for the same body.
import { render } from '@testing-library/react';
import { beforeAll, describe, expect, test } from 'bun:test';
import type * as Y from 'yjs';
import type { TextElement } from '../../deck';
import { RICH } from '../../model/__tests__/docs';
import type { ParagraphData } from '../../model/__tests__/docOf';
import { Paragraphs } from '../../stage/TextBody';
import { BOX, benchOf, bodyIn, deckOf, fromOther, open, openDom, type Bench } from './bench';

beforeAll(openDom);

const styles = (style: CSSStyleDeclaration) =>
  Object.fromEntries(
    Array.from({ length: style.length }, (_, i) => style.item(i))
      .filter((name) => !name.startsWith('--'))
      .map((name) => [name, style.getPropertyValue(name)])
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
/** What the `::before` of a sign gets from the variables of its paragraph. */
function signStyles(style: CSSStyleDeclaration) {
  const sign = document.createElement('span');
  for (const name of Array.from({ length: style.length }, (_, i) => style.item(i))) {
    if (name.startsWith('--sign-')) sign.style.setProperty(name.slice('--sign-'.length), style.getPropertyValue(name));
  }
  return styles(sign.style);
}

/** Each letter with the look of the element around it, so that how the runs are cut does not count. */
const letters = (nodes: Iterable<Element>) => {
  const out: unknown[] = [];
  for (const node of nodes) {
    if (node.tagName === 'BR') out.push('break');
    else {
      const text = node.textContent ?? '';
      out.push(...[...text].map((letter) => ({ letter, ...styles((node as HTMLElement).style) })));
    }
  }
  return out;
};

function onStage(bench: Bench, page = BOX.page, id = 'a') {
  const shown = bench.model.page(page)!;
  const { text } = shown.elements.find((element) => element.id === id) as TextElement;
  const { container } = render(<Paragraphs paragraphs={text.paragraphs} fit={text.fit} number={shown.number} live={null} />);
  return [...container.querySelectorAll<HTMLElement>('[data-paragraph]')].map((block) => {
    const sign = block.querySelector<HTMLElement>('[data-sign]');
    const runs = [...block.children].filter((child) => child !== sign);
    // The stage ends such a paragraph with a break that holds its last line open.
    const last = block.lastElementChild;
    if (last?.tagName === 'BR' && (runs.length === 1 || runs.at(-2)?.tagName === 'BR')) runs.pop();
    return { block: styles(block.style), sign: sign && { text: sign.textContent, style: styles(sign.style) }, letters: letters(runs) };
  });
}

const inEditor = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>('[data-paragraph]')].map((block) => {
    const sign = block.getAttribute('data-sign');
    return {
      block: styles(block.style),
      sign: sign === null ? null : { text: sign, style: signStyles(block.style) },
      letters: letters([...block.children].flatMap((child) => leaves(child)).filter((child) => !child.classList.contains('ProseMirror-trailingBreak'))),
    };
  });
/** A mark is an element of its own around the styled one. */
const leaves = (node: Element): Element[] =>
  node.children.length === 0 || node.hasAttribute('data-number') ? [node] : [...node.children].flatMap(leaves);

const ATTRS: ParagraphData[] = [
  {}, { attrs: { align: 'justify' } }, { attrs: { level: 3 } }, { attrs: { list: 'bullet' } }, { attrs: { list: 'bullet', bullet: '\u2013' } },
  { attrs: { list: 'number', numbering: 'I.', start: 4 } }, { attrs: { list: 'number' } }, { attrs: { list: 'none' } },
  { attrs: { list: 'bullet', indent: 500_000, hanging: 200_000 } }, { attrs: { list: 'bullet', indent: 0, hanging: 0 } },
  { attrs: { lineSpacing: 150_000 } }, { attrs: { spaceBefore: 600, spaceAfter: 1200 } },
].map((paragraph) => ({ ...paragraph, content: ['words'] }));

const MARKS: [string, Record<string, unknown>][] = [
  ['plain', {}], ['bold', { bold: {} }], ['not bold', { bold: { off: true } }], ['italic', { italic: {} }], ['underline', { underline: {} }],
  ['strike', { strike: {} }], ['both lines', { underline: {}, strike: {} }], ['size', { size: { value: 4050 } }], ['font', { font: { value: 'Arial' } }],
  ['theme font', { font: { value: '+major' } }], ['color', { color: { value: { c: 'accent1', tint: 40 } } }], ['clear', { color: { value: { c: '#ff0000', alpha: 50_000 } } }],
  ['link', { link: { href: 'https://example.com' }, underline: {}, color: { value: { c: 'hlink' } } }],
  ['all', { bold: {}, italic: {}, size: { value: 900 }, font: { value: 'x"y' } }],
];

describe('the open text looks like the stage', () => {
  test.each([
    ['every attribute', ATTRS, {}],
    ['every mark', MARKS.map(([name, marks]) => ({ content: [[name, marks], ' after'] })), {}],
    ['breaks and slide numbers', [
      { content: ['a', { el: 'hardBreak' }, 'b', { el: 'slideNumber' }] }, { content: ['a', { el: 'hardBreak' }] },
      { content: [{ el: 'hardBreak' }] }, { content: [{ el: 'slideNumber' }] }, {},
    ], {}],
    ['text shrunk to fit', [...ATTRS, { content: [['big', { size: { value: 4000 } }], 'small'] }], { fit: [62_500, 20_000] }],
  ] as [string, ParagraphData[], Record<string, unknown>][])('%s', (_name, body, more) => {
    const bench = benchOf(deckOf(body, more));
    const { editor } = open(bench);
    expect(inEditor(editor.view.dom)).toEqual(onStage(bench));
  });

  test('level styles of the layout and the master, and numbers that go on', () => {
    const bench = benchOf(RICH);
    const { editor } = open(bench, { page: 's', element: 'b' });
    expect(inEditor(editor.view.dom)).toEqual(onStage(bench, 's', 'b'));
  });

  test('the signs and the number are not in the text', () => {
    const bench = benchOf(deckOf([{ attrs: { list: 'number' }, content: ['one', { el: 'slideNumber' }] }]));
    const { editor } = open(bench);
    expect(editor.state.doc.textContent).toBe('one');
    expect(editor.view.serializeForClipboard(editor.state.doc.slice(0)).dom.textContent).toBe('one');
  });

  test('a paragraph that somebody else adds moves the numbers here', () => {
    const list = { list: 'number' };
    const bench = benchOf(deckOf([{ attrs: list, content: ['one'] }, { attrs: list, content: ['two'] }]));
    const { editor } = open(bench);
    fromOther(bench.doc, (doc) => {
      const body = bodyIn(doc);
      body.insert(0, [(body.get(0) as Y.XmlElement).clone()]);
    });
    expect(inEditor(editor.view.dom).map(({ sign }) => sign?.text)).toEqual(['1.', '2.', '3.']);
    expect(inEditor(editor.view.dom)).toEqual(onStage(bench));
  });

  test('a new theme, level style or place in the deck shows at once', () => {
    const bench = benchOf(deckOf([{ content: [['a', { color: { value: { c: 'accent1' } } }], { el: 'slideNumber' }] }]));
    const { editor } = open(bench);
    const first = inEditor(editor.view.dom);
    fromOther(bench.doc, (doc) => {
      const pages = doc.getMap('pages') as Y.Map<Y.Map<unknown>>;
      const master = pages.get('m')!;
      master.set('colors', { ...(master.get('colors') as object), accent1: '#ABCDEF' });
      master.set('otherStyle', [{ size: 5000 }]);
    });
    expect(inEditor(editor.view.dom)).not.toEqual(first);
    expect(inEditor(editor.view.dom)).toEqual(onStage(bench));
  });
});
