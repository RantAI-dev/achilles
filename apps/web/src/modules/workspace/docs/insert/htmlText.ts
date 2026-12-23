// What the reader of pasted HTML asks of an element: whether it is shown at all, what its style says,
// and the text runs it collects.
import type { Mark, Node, Schema } from '@tiptap/pm/model';
import { isAllowedUrl } from '../editor/attributeRules';
import { DOC_LIMITS, utf8Length } from './limits';

/**
 * Elements whose content the page does not show. What stands inside `object`, `video`, `audio`,
 * `iframe` or `canvas` is for a browser that cannot show them, so it is not seen in the source and
 * stays out; `desc`, `defs` and `metadata` are the parts of a drawing that are not drawn.
 */
const NEVER = new Set(
  'script style template noscript iframe frame frameset object embed applet math head meta link title base select audio video canvas map desc defs metadata'.split(' '),
);

export function styleOf(element: Element): Map<string, string> {
  const found = new Map<string, string>();
  for (const rule of (element.getAttribute('style') ?? '').split(';')) {
    const at = rule.indexOf(':');
    if (at > 0) found.set(rule.slice(0, at).trim().toLowerCase(), rule.slice(at + 1).trim().toLowerCase());
  }
  return found;
}

export function isHidden(element: Element, style = styleOf(element)): boolean {
  return (
    NEVER.has(element.localName) ||
    element.hasAttribute('hidden') ||
    style.get('display') === 'none' ||
    style.get('visibility') === 'hidden' ||
    style.get('mso-hide') === 'all' ||
    // The bullet or number Word writes as text before a list paragraph.
    style.get('mso-list') === 'ignore' ||
    // The box of a checklist in Google Docs, which is a picture.
    element.getAttribute('aria-roledescription') === 'checkbox'
  );
}

/** The shown text below a node, without recursion: for HTML nested too deeply to walk. */
export function textBelow(root: globalThis.Node): string {
  const out: string[] = [];
  const todo: globalThis.Node[] = [root];
  while (todo.length > 0) {
    const node = todo.pop()!;
    if (node.nodeType === 3) out.push(node.nodeValue ?? '');
    if (node.nodeType !== 1 || isHidden(node as Element)) continue;
    for (let i = node.childNodes.length - 1; i >= 0; i -= 1) todo.push(node.childNodes[i]);
  }
  return out.join('');
}

export function marksFor(schema: Schema, element: Element, style: Map<string, string>, marks: readonly Mark[], inHeading: boolean) {
  const { bold, italic, underline, strike, code, link } = schema.marks;
  let set = marks;
  const add = (mark: Mark) => (set = mark.addToSet(set));
  const name = element.localName;
  if (name === 'strong' || name === 'b') add(bold.create());
  if (name === 'em' || name === 'i') add(italic.create());
  if (name === 'u' || name === 'ins') add(underline.create());
  if (name === 's' || name === 'strike' || name === 'del') add(strike.create());
  if (name === 'code' || name === 'kbd' || name === 'samp' || name === 'tt') add(code.create());

  const weight = style.get('font-weight') ?? '';
  // Google Docs wraps all it copies in a `b` that is not bold.
  if (weight === 'normal' || Number(weight) < 600) set = weight ? bold.removeFromSet(set) : set;
  else if (weight && !inHeading && (weight.startsWith('bold') || Number(weight) >= 600)) add(bold.create());
  const slant = style.get('font-style');
  if (slant === 'italic') add(italic.create());
  if (slant === 'normal') set = italic.removeFromSet(set);
  const line = `${style.get('text-decoration') ?? ''} ${style.get('text-decoration-line') ?? ''}`;
  // A link is underlined by its source, which is not a mark somebody set.
  if (line.includes('underline') && !set.some((mark) => mark.type === link)) add(underline.create());
  if (line.includes('line-through')) add(strike.create());

  const href = name === 'a' ? element.getAttribute('href')?.trim() : undefined;
  if (href && isAllowedUrl(href)) {
    set = underline.removeFromSet(set);
    add(link.create({ href }));
  }
  return set;
}

/** The text of one block while it is read, with white space collapsed as a browser shows it. */
export class Run {
  private parts: { node: Node; kept: boolean }[] = [];

  constructor(private readonly schema: Schema) {}

  get isEmpty(): boolean {
    return this.parts.length === 0;
  }

  private endsInSpace(): boolean {
    const last = this.parts[this.parts.length - 1]?.node;
    return !last || !last.isText || last.text!.endsWith(' ');
  }

  /** `kept` when the source says its white space counts. */
  text(value: string, marks: readonly Mark[], kept: boolean): void {
    // Control characters are no text of a page.
    let text = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
    if (kept) {
      const lines = text.split(/\r\n?|\n/);
      for (const [index, line] of lines.entries()) {
        if (index > 0) this.break();
        if (line) this.parts.push({ node: this.schema.text(line, marks), kept });
      }
      return;
    }
    text = text.replace(/[ \t\r\n]+/g, ' ');
    if (this.endsInSpace() && text.startsWith(' ')) text = text.slice(1);
    if (text) this.parts.push({ node: this.schema.text(text, marks), kept });
  }

  break(): void {
    this.parts.push({ node: this.schema.nodes.hardBreak.create(), kept: false });
  }

  /**
   * The content collected so far, and empties the run. Null when there is nothing to show, `[]` for
   * an empty line, which is a break or a non-breaking space alone.
   */
  take(): Node[] | null {
    const parts = this.parts;
    this.parts = [];
    if (parts.length === 0) return null;
    const blank = parts.every(({ node }) => !node.isText || node.text!.trim() === '');
    if (blank) return parts.some(({ node }) => !node.isText || node.text!.includes('\u00a0')) ? [] : null;
    while (!parts[parts.length - 1].node.isText) parts.pop();
    const last = parts[parts.length - 1];
    if (!last.kept && last.node.text!.endsWith(' ')) {
      const text = last.node.text!.slice(0, -1);
      if (text) parts[parts.length - 1] = { node: this.schema.text(text, last.node.marks), kept: false };
      else parts.pop();
    }
    return parts.map((part) => part.node);
  }
}

/** The content of a text block in pieces that each hold no more bytes than one may. */
export function pieces(schema: Schema, content: readonly Node[]): Node[][] {
  const out: Node[][] = [[]];
  let room: number = DOC_LIMITS.maxTextblockBytes;
  for (const node of content) {
    if (!node.isText || utf8Length(node.text!) <= room) {
      if (node.isText) room -= utf8Length(node.text!);
      out[out.length - 1].push(node);
      continue;
    }
    let part = '';
    for (const char of node.text!) {
      const bytes = utf8Length(char);
      if (bytes > room) {
        if (part) out[out.length - 1].push(schema.text(part, node.marks));
        out.push([]);
        part = '';
        room = DOC_LIMITS.maxTextblockBytes;
      }
      part += char;
      room -= bytes;
    }
    if (part) out[out.length - 1].push(schema.text(part, node.marks));
  }
  return out;
}
