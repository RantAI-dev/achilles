// Pasted HTML as blocks of the document: only what the list below names keeps its shape, the rest is
// its text. `DOMParser` gives a document that runs nothing and loads nothing.
import type { Mark, Node, Schema } from '@tiptap/pm/model';
import { BLOB_PREFIX, cleanAttrs } from '../editor/attributeRules';
import { isHidden, marksFor, pieces, Run, styleOf, textBelow } from './htmlText';
import { lists, listsByLevel, table, tableLines, TABLE_DEPTH, type Cell, type Item } from './pasteBlocks';

/** Deeper than this the walk stops and takes the text, so that no HTML can exhaust the stack. */
const MAX_HTML_DEPTH = 200;
const BLOCKS = new Set(
  // `text` is one label of a drawing.
  'address article aside body center dd details dialog div dl dt fieldset figcaption figure footer form header legend li main nav p section summary caption tbody thead tfoot tr td th text'.split(' '),
);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Context {
  schema: Schema;
  /** Images copied in this app: blob to the document it was copied from, null when it says none. */
  images: Map<string, string | null>;
  /** Whether there was any image, kept or not. */
  pictured: boolean;
  fromEditor: boolean;
}

interface State {
  marks: readonly Mark[];
  kept: boolean;
  depth: number;
}

const checkbox = (item: Element) =>
  Array.from(item.getElementsByTagName('input')).find(
    (input) => input.getAttribute('type') === 'checkbox' && input.closest('li') === item,
  );

const span = (cell: Element, name: string, max: number) => {
  const value = Math.floor(Number(cell.getAttribute(name)));
  return value >= 1 ? Math.min(value, max) : 1;
};

class Reader {
  private blocks: Node[] = [];
  private run: Run;
  private word: (Item & { level: number })[] = [];

  constructor(
    private readonly context: Context,
    private readonly room: number,
    private readonly heading = false,
  ) {
    this.run = new Run(context.schema);
  }

  private inner(room: number, heading = this.heading): Reader {
    return new Reader(this.context, room, heading);
  }

  /** Ends the paragraph being read. */
  private flush(): void {
    const content = this.run.take();
    if (content === null) return;
    this.endWord();
    for (const part of pieces(this.context.schema, content)) {
      this.blocks.push(this.context.schema.nodes.paragraph.create(null, part));
    }
  }

  private endWord(): void {
    if (this.word.length === 0) return;
    const items = this.word;
    this.word = [];
    this.blocks.push(...listsByLevel(this.context.schema, items, this.room));
  }

  private push(...nodes: Node[]): void {
    this.flush();
    this.endWord();
    this.blocks.push(...nodes);
  }

  end(): Node[] {
    this.flush();
    this.endWord();
    return this.blocks;
  }

  children(of: globalThis.Node, state: State): void {
    for (const child of Array.from(of.childNodes)) this.read(child, state);
  }

  private read(node: globalThis.Node, state: State): void {
    if (node.nodeType === 3) {
      const value = node.nodeValue ?? '';
      // The white space between two Word list paragraphs does not end the list.
      if (this.word.length > 0 && this.run.isEmpty && value.trim() === '') return;
      this.run.text(value, state.marks, state.kept);
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    const style = styleOf(element);
    if (isHidden(element, style)) return;
    if (state.depth > MAX_HTML_DEPTH) {
      this.run.text(textBelow(element), state.marks, state.kept);
      return;
    }
    const space = style.get('white-space') ?? '';
    const next: State = {
      marks: marksFor(this.context.schema, element, style, state.marks, this.heading),
      // A text box shows its lines as they are written.
      kept: space ? space.startsWith('pre') || space === 'break-spaces' : element.localName === 'textarea' || state.kept,
      depth: state.depth + 1,
    };
    this.element(element, style, next);
  }

  private element(element: Element, style: Map<string, string>, state: State): void {
    const name = element.localName;
    const { schema } = this.context;
    if (name === 'br') {
      // Chrome ends what it copies with a break that is not in the source.
      if (element.getAttribute('class') !== 'Apple-interchange-newline') this.run.break();
    } else if (name === 'img') this.image(element, state);
    else if (/^h[1-6]$/.test(name)) this.title(element, Number(name[1]), state);
    else if (name === 'blockquote') this.quote(element, state);
    else if (name === 'ul' || name === 'ol') this.push(...lists(schema, this.items(element, state), this.room));
    else if (name === 'pre') this.code(element);
    else if (name === 'hr') this.push(schema.nodes.horizontalRule.create());
    else if (name === 'table') this.table(element, state);
    else if (/^l\d+/.test(style.get('mso-list') ?? '')) this.wordItem(element, style, state);
    else if (BLOCKS.has(name)) {
      this.flush();
      const before = this.blocks.length;
      this.children(element, state);
      // `<p>&nbsp;</p>` is an empty line; an empty element is nothing, except from an editor like
      // this one, which writes its empty lines that way.
      this.flush();
      if (this.context.fromEditor && name === 'p' && this.blocks.length === before) {
        this.push(schema.nodes.paragraph.create());
      }
    } else this.children(element, state);
  }

  private image(element: Element, state: State): void {
    this.context.pictured = true;
    const alt = element.getAttribute('alt')?.trim() ?? '';
    const blob = element.getAttribute('data-blob') ?? '';
    if (!element.hasAttribute('data-doc-image') || !UUID.test(blob)) {
      if (alt) this.run.text(alt, state.marks, false);
      return;
    }
    const side = (name: string) => Number(element.getAttribute(name) ?? NaN);
    const attrs = cleanAttrs('image', {
      src: BLOB_PREFIX + blob,
      alt: alt || null,
      title: element.getAttribute('title'),
      width: side('width'),
      height: side('height'),
    })!;
    const source = element.getAttribute('data-source') ?? '';
    this.context.images.set(blob, UUID.test(source) ? source : null);
    this.push(this.context.schema.nodes.image.create(attrs));
  }

  private title(element: Element, level: number, state: State): void {
    const reader = this.inner(this.room, true);
    reader.children(element, state);
    const { schema } = this.context;
    const read = reader.end();
    const content: Node[] = [];
    const rest: Node[] = [];
    for (const block of read) {
      if (!block.isTextblock) rest.push(block);
      else {
        if (content.length > 0) content.push(schema.nodes.hardBreak.create());
        content.push(...block.content.content);
      }
    }
    const parts = content.length > 0 ? pieces(schema, content) : this.context.fromEditor ? [[]] : [];
    this.push(...parts.map((part) => schema.nodes.heading.create({ level }, part)), ...rest);
  }

  private quote(element: Element, state: State): void {
    const fits = this.room >= 2;
    const reader = this.inner(fits ? this.room - 1 : this.room);
    reader.children(element, state);
    const read = reader.end();
    if (read.length === 0) this.push();
    else if (fits) this.push(this.context.schema.nodes.blockquote.create(null, read));
    else this.push(...read);
  }

  private items(list: Element, state: State): Item[] {
    const ordered = list.localName === 'ol';
    if (state.depth > MAX_HTML_DEPTH) {
      const reader = this.inner(1);
      reader.run.text(textBelow(list), state.marks, state.kept);
      return [{ kind: ordered ? 'orderedList' : 'bulletList', checked: false, blocks: reader.end() }];
    }
    const start = Number(list.getAttribute('start') ?? 1);
    const attrs = ordered
      ? cleanAttrs('orderedList', { start, type: list.getAttribute('type') })!
      : undefined;
    const items: Item[] = [];
    for (const child of Array.from(list.children)) {
      if (isHidden(child)) continue;
      const nested = child.localName === 'ul' || child.localName === 'ol';
      // Google Docs puts a list below an item beside it, not inside it.
      if (nested) {
        const below = this.items(child, { ...state, depth: state.depth + 1 });
        const last = items[items.length - 1];
        if (!last) items.push(...below);
        else last.blocks.push(...lists(this.context.schema, below, this.room - 2));
        continue;
      }
      const box = checkbox(child);
      const task =
        !!box ||
        child.getAttribute('role') === 'checkbox' ||
        child.getAttribute('data-type') === 'taskItem' ||
        child.hasAttribute('data-checked');
      const reader = this.inner(Math.max(1, this.room - 2));
      reader.read(child, { ...state, depth: state.depth + 1 });
      items.push({
        kind: task ? 'taskList' : ordered ? 'orderedList' : 'bulletList',
        checked:
          !!box?.hasAttribute('checked') ||
          child.getAttribute('aria-checked') === 'true' ||
          child.getAttribute('data-checked') === 'true',
        blocks: reader.end(),
        attrs: task ? undefined : attrs,
      });
    }
    return items;
  }

  private wordItem(element: Element, style: Map<string, string>, state: State): void {
    const level = Number(/level(\d+)/.exec(style.get('mso-list')!)?.[1] ?? 1);
    const marker = Array.from(element.getElementsByTagName('span'))
      .find((part) => styleOf(part).get('mso-list') === 'ignore')
      ?.textContent?.trim();
    // A number or a letter and a dot or a bracket; everything else is a bullet.
    const ordered = /^\(?(\d+|[a-z]{1,4})[.)]/i.test(marker ?? '');
    const reader = this.inner(Math.max(1, this.room - 2));
    reader.children(element, state);
    this.flush();
    this.word.push({ kind: ordered ? 'orderedList' : 'bulletList', checked: false, blocks: reader.end(), level });
  }

  private code(element: Element): void {
    let text = '';
    const collect = (node: globalThis.Node, depth: number) => {
      if (node.nodeType === 3) text += node.nodeValue ?? '';
      if (node.nodeType !== 1 || isHidden(node as Element)) return;
      if ((node as Element).localName === 'br') text += '\n';
      else if (depth > MAX_HTML_DEPTH) text += textBelow(node);
      else for (const child of Array.from(node.childNodes)) collect(child, depth + 1);
    };
    collect(element, 0);
    text = text.replace(/\r\n?/g, '\n').replace(/\n$/, '');
    const named = `${element.getAttribute('class') ?? ''} ${element.querySelector('code')?.getAttribute('class') ?? ''}`;
    const language = /(?:^|\s)language-([A-Za-z0-9_+#.-]{1,32})(?:\s|$)/.exec(named)?.[1] ?? null;
    const { schema } = this.context;
    const parts = text ? pieces(schema, [schema.text(text)]) : [[]];
    this.push(...parts.map((part) => schema.nodes.codeBlock.create({ language }, part)));
  }

  private table(element: Element, state: State): void {
    const fits = this.room >= TABLE_DEPTH;
    const rows: Cell[][] = [];
    const sections = Array.from(element.children).filter((child) => !isHidden(child));
    for (const caption of sections.filter((child) => child.localName === 'caption')) this.read(caption, state);
    const found = sections.flatMap((child) =>
      child.localName === 'tr' ? [child] : ['thead', 'tbody', 'tfoot'].includes(child.localName) ? Array.from(child.children) : [],
    );
    for (const row of found) {
      if (row.localName !== 'tr' || isHidden(row)) continue;
      const cells: Cell[] = [];
      for (const cell of Array.from(row.children)) {
        if ((cell.localName !== 'td' && cell.localName !== 'th') || isHidden(cell)) continue;
        const reader = this.inner(Math.max(1, fits ? this.room - 3 : this.room));
        reader.read(cell, { ...state, depth: state.depth + 2 });
        const align = styleOf(cell).get('text-align') ?? cell.getAttribute('align')?.toLowerCase() ?? '';
        cells.push({
          header: cell.localName === 'th',
          colspan: span(cell, 'colspan', 50),
          rowspan: span(cell, 'rowspan', 500),
          align: ['left', 'center', 'right'].includes(align) ? align : null,
          blocks: reader.end(),
        });
      }
      rows.push(cells);
    }
    this.push(...(fits ? table(this.context.schema, rows) : tableLines(this.context.schema, rows)));
  }
}

export interface Pasted {
  blocks: Node[];
  images: Map<string, string | null>;
  pictured: boolean;
  /** The source was an editor like this one, so one block of text joins the text it lands in. */
  fromEditor: boolean;
}

/** `room` is how many levels of nodes fit below the node the paste goes into. */
export function readHtml(schema: Schema, html: string, room: number): Pasted {
  const { body } = new DOMParser().parseFromString(html, 'text/html');
  const fromEditor = !!body.querySelector('[data-pm-slice]');
  const context: Context = { schema, images: new Map(), pictured: false, fromEditor };
  const reader = new Reader(context, room);
  reader.children(body, { marks: [], kept: fromEditor, depth: 0 });
  return { blocks: reader.end(), images: context.images, pictured: context.pictured, fromEditor };
}
