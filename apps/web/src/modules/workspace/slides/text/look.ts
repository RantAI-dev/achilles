// How the text of the open body looks: the styles of the stage, laid over the editor as decorations,
// so the document holds only what a person set.
import type { Node } from '@tiptap/pm/model';
import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { CSSProperties } from 'react';
import type { Paragraph, Run, TextBox } from '../deck';
import type { TextRules } from '../model/deckModel';
import { formatNumber, numberParagraphs } from '../model/numbering';
import type { Numbering } from '../model/styleValues';
import { blockCss, fitted, runCss, signCss } from '../stage/textStyle';

export interface Look {
  rules: TextRules;
  fit: TextBox['fit'];
  /** Of the slide; `null` shows `#`. */
  number: number | null;
}

export const lookKey = new PluginKey<{ look: Look; drawn: DecorationSet }>('slideTextLook');

const UNITLESS = new Set(['fontWeight', 'lineHeight', 'opacity']);
const kebab = (name: string) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
const cssValue = (name: string, value: unknown) => (typeof value === 'number' && value !== 0 && !UNITLESS.has(name) ? `${value}px` : String(value));

/** Styles as React writes them, for elements that ProseMirror draws. */
export const cssText = (style: CSSProperties, prefix = '') =>
  Object.entries(style)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => `${prefix}${kebab(name)}: ${cssValue(name, value)}`)
    .join('; ');

/**
 * The sign is drawn before the text by CSS and is no element: a browser puts the caret and a
 * composition wrong beside one that cannot be edited.
 */
const SIGN = [
  'before:content-[attr(data-sign)] before:[font-family:var(--sign-font-family)] before:[font-size:var(--sign-font-size)]',
  'before:[font-weight:var(--sign-font-weight)] before:[font-style:var(--sign-font-style)] before:[color:var(--sign-color)]',
  'before:[text-decoration-line:var(--sign-text-decoration-line)] before:[display:var(--sign-display)]',
  'before:[margin-left:var(--sign-margin-left)] before:[min-width:var(--sign-min-width)] before:[padding-right:var(--sign-padding-right)]',
].join(' ');

type Read = Omit<Paragraph, 'sign'> & { list: 'none' | 'bullet' | 'number'; bullet: string; numbering: string; start: number };
const read = new WeakMap<TextRules, WeakMap<Node, Read>>();

const marksOf = (node: Node) => Object.fromEntries(node.marks.map((mark) => [mark.type.name, mark.attrs]));

/** A key press makes one new paragraph; the others are known already. */
function readParagraph(node: Node, rules: TextRules): Read {
  let known = read.get(rules);
  if (!known) read.set(rules, (known = new WeakMap()));
  let found = known.get(node);
  if (!found) {
    const { base, ...rest } = rules.paragraph(node.attrs);
    const runs: Run[] = node.content.content.map((child): Run => {
      if (child.type.name === 'hardBreak') return { type: 'break' };
      if (child.type.name === 'slideNumber') return { type: 'slideNumber', style: base, link: null };
      return { type: 'text', text: child.text ?? '', style: rules.run(node.attrs, marksOf(child)), link: null };
    });
    known.set(node, (found = { ...rest, base, runs }));
  }
  return found;
}

/** The paragraphs of the editor as the stage would draw them, one run for each inline node. */
export function shownParagraphs(doc: Node, { rules, fit }: Pick<Look, 'rules' | 'fit'>): Paragraph[] {
  const found = doc.content.content.map((node) => readParagraph(node, rules));
  const numbers = numberParagraphs(
    found.map(({ style, list, numbering, start }) => ({ level: style.level, list, numbering: numbering as Numbering, start })),
  );
  return found.map(({ style, base, runs, list, bullet, numbering }, at) => {
    const number = numbers[at];
    const sign = list === 'bullet' ? bullet : number === null ? null : formatNumber(number, numbering as Numbering);
    return fitted({ style, base, runs, sign }, fit);
  });
}

function draw(doc: Node, look: Look): DecorationSet {
  const drawn: Decoration[] = [];
  const paragraphs = shownParagraphs(doc, look);
  doc.forEach((node, offset, index) => {
    const paragraph = paragraphs[index];
    const { sign } = paragraph;
    const style = cssText(blockCss(paragraph));
    drawn.push(
      Decoration.node(
        offset,
        offset + node.nodeSize,
        sign === null ? { style } : { style: `${style}; ${cssText(signCss(paragraph), '--sign-')}`, class: SIGN, 'data-sign': sign },
      ),
    );
    node.forEach((child, start, at) => {
      const run = paragraph.runs[at];
      if (run.type === 'break') return;
      const from = offset + 1 + start;
      const attrs = { style: cssText(runCss(run.style)) };
      drawn.push(
        run.type === 'text'
          ? Decoration.inline(from, from + child.nodeSize, { ...attrs, nodeName: 'span' })
          : Decoration.node(from, from + child.nodeSize, attrs, { number: String(look.number ?? '#') }),
      );
    });
  });
  return DecorationSet.create(doc, drawn);
}

export const lookOf = (state: EditorState): Look => lookKey.getState(state)!.look;

/** A transaction with a `Look` under `lookKey` shows the text anew. */
export const lookPlugin = (first: Look) =>
  new Plugin({
    key: lookKey,
    state: {
      init: (_, { doc }) => ({ look: first, drawn: draw(doc, first) }),
      apply(tr, before) {
        const look = (tr.getMeta(lookKey) as Look | undefined) ?? before.look;
        return look === before.look && !tr.docChanged ? before : { look, drawn: draw(tr.doc, look) };
      },
    },
    props: { decorations: (state) => lookKey.getState(state)?.drawn },
  });
