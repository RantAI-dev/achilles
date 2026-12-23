// The nodes and marks of a text body, exactly those of docs/slides.md.
import { Extension, Mark, Node, getSchema, type Extensions } from '@tiptap/core';
import type { Schema } from '@tiptap/pm/model';
import { MARKS, PARAGRAPH_ATTRS } from './bodyRules';

const Body = Node.create({ name: 'doc', topNode: true, content: 'paragraph+' });
const Text = Node.create({ name: 'text', group: 'inline' });

/** The attributes as JSON in our own clipboard; what comes back is checked like any other change. */
const written = (attrs: Record<string, unknown>) =>
  JSON.stringify(Object.fromEntries(Object.entries(attrs).filter(([, value]) => value !== null && value !== undefined)));

function readAttrs(element: HTMLElement): Record<string, unknown> | false {
  try {
    const found: unknown = JSON.parse(element.dataset.attrs ?? '');
    return typeof found === 'object' && found !== null && !Array.isArray(found) ? (found as Record<string, unknown>) : false;
  } catch {
    return false;
  }
}

/** On whatever our own clipboard holds, so a paste can tell it from a stranger's. */
export const OWN = 'data-slide-text';

const hidden = { rendered: false, parseHTML: () => null };

const Paragraph = Node.create({
  name: 'paragraph',
  group: 'block',
  content: 'inline*',
  addAttributes: () => Object.fromEntries(Object.keys(PARAGRAPH_ATTRS).map((name) => [name, { ...hidden, default: null }])),
  parseHTML: () => [{ tag: `div[${OWN}="paragraph"]`, getAttrs: readAttrs }],
  renderHTML: ({ node }) => ['div', { [OWN]: 'paragraph', 'data-attrs': written(node.attrs) }, 0],
  addNodeView: () => () => {
    const dom = document.createElement('div');
    dom.dataset.paragraph = '';
    // The look comes from decorations, so another attribute needs no new element: a new one would end
    // the composition of whoever types in it.
    return { dom, contentDOM: dom, update: (node) => node.type.name === 'paragraph' };
  },
});

const HardBreak = Node.create({
  name: 'hardBreak',
  group: 'inline',
  inline: true,
  selectable: false,
  linebreakReplacement: true,
  parseHTML: () => [{ tag: `br[${OWN}]` }],
  renderHTML: () => ['br', { [OWN]: 'break' }],
  addNodeView: () => () => ({ dom: document.createElement('br') }),
  renderText: () => '\n',
});

const SlideNumber = Node.create({
  name: 'slideNumber',
  group: 'inline',
  inline: true,
  atom: true,
  parseHTML: () => [{ tag: `span[${OWN}="number"]` }],
  renderHTML: () => ['span', { [OWN]: 'number' }],
  addNodeView: () => ({ decorations }) => {
    const dom = document.createElement('span');
    // The number comes as a decoration: it changes when somebody moves a slide. It is text of the
    // element, for beside an empty one a browser loses its place in a composition.
    const show = (drawn: readonly { spec: { number?: string } }[]) => {
      const number = drawn.find(({ spec }) => spec.number !== undefined)?.spec.number ?? '#';
      if (dom.textContent !== number) dom.textContent = number;
      return true;
    };
    dom.dataset.number = '';
    show(decorations);
    return { dom, update: (node, drawn) => node.type.name === 'slideNumber' && show(drawn) };
  },
  renderText: () => '#',
});

const marks = Object.entries(MARKS).map(([name, { keys }]) =>
  Mark.create({
    name,
    // Words typed after a link are not part of it.
    inclusive: name !== 'link',
    addAttributes: () => Object.fromEntries(keys.map((key) => [key, { ...hidden, default: undefined }])),
    parseHTML: () => [{ tag: `span[${OWN}="${name}"]`, getAttrs: readAttrs }],
    renderHTML: ({ mark }) => ['span', { [OWN]: name, 'data-attrs': written(mark.attrs) }, 0],
  }),
);

/**
 * ProseMirror gives a mark every key its type names, and the binding writes them all. The server
 * refuses a link with both of its keys, and a key more than stored writes the mark anew at each
 * change beside it. So a mark here holds the keys it was given and no other.
 */
export function exactMarks(schema: Schema): Schema {
  for (const type of Object.values(schema.marks)) {
    const create = type.create.bind(type);
    type.create = (attrs = null) => {
      // Never without attributes: ProseMirror hands out one shared mark for those.
      const mark = create(attrs ?? {});
      const own = mark.attrs as Record<string, unknown>;
      for (const key of Object.keys(own)) if (own[key] === undefined) delete own[key];
      return mark;
    };
  }
  return schema;
}

const ExactMarks = Extension.create({
  name: 'exactMarks',
  onBeforeCreate() {
    exactMarks(this.editor.schema);
  },
});

export const bodyExtensions: Extensions = [Body, Text, Paragraph, HardBreak, SlideNumber, ...marks, ExactMarks];

export const bodySchema = (): Schema => exactMarks(getSchema(bodyExtensions));
