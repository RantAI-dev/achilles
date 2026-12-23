import { readDeclarations } from './css';
import { MAX_TEXT } from './limits';
import { cutText, toLf } from './cellText';
import type { Dropped } from './types';

/** How white space is shown: collapsed, kept, or only its line breaks kept. */
export type Space = 'collapse' | 'keep' | 'lines';

export function spaceOf(value: string | undefined, inherited: Space): Space {
  switch (value?.toLowerCase()) {
    case 'pre':
    case 'pre-wrap':
    case 'break-spaces':
      return 'keep';
    case 'pre-line':
      return 'lines';
    case 'normal':
    case 'nowrap':
      return 'collapse';
    default:
      return inherited;
  }
}

const UNSHOWN = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'TITLE', 'HEAD']);
const PICTURES = new Set(['IMG', 'PICTURE', 'VIDEO', 'AUDIO', 'SVG', 'CANVAS', 'OBJECT', 'EMBED', 'IFRAME']);
const BLOCKS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'CAPTION', 'DD', 'DIV', 'DL', 'DT', 'FIGURE', 'FOOTER', 'H1', 'H2', 'H3',
  'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TBODY', 'TFOOT', 'THEAD',
  'TR', 'UL',
]);
const COLLAPSIBLE = /[ \t\r\n\f]+/g;

export const isHidden = (element: Element): boolean => {
  const style = element.getAttribute('style');
  return !!style && /display/i.test(style) && readDeclarations(style).get('display')?.toLowerCase() === 'none';
};

/** The elements and texts inside `root`, as lines and spaces a browser would show. */
export function cellText(root: Element, space: Space, dropped: Set<Dropped>): string {
  const parts: string[] = [];
  let length = 0;
  let pendingBreak = false;
  let pendingSpace = false;
  let atLineStart = true;
  let endsInBr = false;
  const push = (text: string) => {
    parts.push(text);
    length += text.length;
    atLineStart = text.endsWith('\n');
  };
  const emit = (text: string) => {
    if (!text) return;
    if (pendingBreak && parts.length) push('\n');
    else if (pendingSpace && !atLineStart) push(' ');
    pendingBreak = pendingSpace = endsInBr = false;
    push(text);
  };
  const text = (data: string, mode: Space) => {
    if (mode === 'keep') return emit(toLf(data));
    if (mode === 'lines') return toLf(data).split('\n').forEach((line, i) => {
      if (i) br();
      text(line, 'collapse');
    });
    const collapsed = data.replace(COLLAPSIBLE, ' ');
    const from = collapsed.startsWith(' ') ? 1 : 0;
    const to = collapsed.endsWith(' ') ? collapsed.length - 1 : collapsed.length;
    if (from) pendingSpace = true;
    emit(collapsed.slice(from, Math.max(from, to)));
    if (to < collapsed.length) pendingSpace = true;
  };
  const br = () => {
    if (pendingBreak && parts.length) push('\n');
    pendingBreak = pendingSpace = false;
    push('\n');
    endsInBr = true;
  };

  // Its own stack, because a page can nest elements deeper than calls can go.
  const stack: ({ node: Node; space: Space } | { leave: true })[] = [];
  const enter = (element: Element, mode: Space) => {
    for (let node = element.lastChild; node; node = node.previousSibling) stack.push({ node, space: mode });
  };
  enter(root, space);
  while (stack.length && length <= MAX_TEXT) {
    const item = stack.pop();
    if (!item) break;
    if ('leave' in item) {
      pendingBreak = true;
      continue;
    }
    const { node } = item;
    if (node.nodeType === 3) text((node as Text).data, item.space);
    if (node.nodeType !== 1) continue;
    const element = node as Element;
    const tag = element.tagName.toUpperCase();
    if (PICTURES.has(tag)) dropped.add('images');
    if (PICTURES.has(tag) || UNSHOWN.has(tag) || isHidden(element)) continue;
    if (tag === 'BR') {
      br();
      continue;
    }
    if (BLOCKS.has(tag)) {
      pendingBreak = true;
      stack.push({ leave: true });
    }
    if (tag === 'TD' || tag === 'TH') pendingSpace = true;
    const style = element.getAttribute('style');
    const own = style && /white-space/i.test(style) ? readDeclarations(style).get('white-space') : undefined;
    enter(element, spaceOf(own ?? (tag === 'PRE' ? 'pre' : undefined), item.space));
  }
  // A break that ends the last line shows no line of its own.
  if (endsInBr) parts.pop();
  const out = parts.join('').replaceAll('\u00a0', ' ');
  if (out.length > MAX_TEXT) dropped.add('text');
  return cutText(out, MAX_TEXT);
}
