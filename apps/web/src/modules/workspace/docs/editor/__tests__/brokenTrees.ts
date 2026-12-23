// The trees a client, or two changes at once, can leave that the editor cannot show.
import * as Y from 'yjs';
import { fromServer } from './helpers';

export const el = (name: string, ...children: (Y.XmlElement | Y.XmlText)[]): Y.XmlElement => {
  const node = new Y.XmlElement(name);
  node.insert(0, children);
  return node;
};

export const line = (value: string): Y.XmlElement => el('paragraph', new Y.XmlText(value));

const KEPT = '<paragraph>keep</paragraph><paragraph>end</paragraph>';
const inFront = (tree: () => Y.XmlElement) => (root: Y.XmlFragment) => root.insert(0, [tree()]);

/** Each is made of a document of the two lines `keep` and `end`; `mended` is what a mend leaves. */
export const breaks = {
  'an empty list': { make: inFront(() => el('bulletList')), mended: KEPT },
  'a list item without a paragraph': {
    make: inFront(() => el('bulletList', el('listItem'))),
    mended: `<bulletlist><listitem><paragraph></paragraph></listitem></bulletlist>${KEPT}`,
  },
  'an empty quote': {
    make: inFront(() => el('blockquote')),
    mended: `<blockquote><paragraph></paragraph></blockquote>${KEPT}`,
  },
  'a table without rows': { make: inFront(() => el('table')), mended: KEPT },
  'a row without cells': {
    make: inFront(() => el('table', el('tableRow', el('tableCell', line('a'))), el('tableRow'))),
    mended: `<table><tablerow><tablecell><paragraph>a</paragraph></tablecell></tablerow></table>${KEPT}`,
  },
  'an empty cell': {
    make: inFront(() => el('table', el('tableRow', el('tableCell')))),
    mended: `<table><tablerow><tablecell><paragraph></paragraph></tablecell></tablerow></table>${KEPT}`,
  },
  'a nested list first': {
    make: inFront(() => el('bulletList', el('listItem', el('bulletList', el('listItem', line('inner')))))),
    mended:
      '<bulletlist><listitem><paragraph></paragraph><bulletlist><listitem><paragraph>inner</paragraph></listitem>' +
      `</bulletlist></listitem></bulletlist>${KEPT}`,
  },
  'an empty document': {
    make: (root: Y.XmlFragment) => root.delete(0, root.length),
    mended: '<paragraph></paragraph>',
  },
};

export type Kind = keyof typeof breaks;

export const broken = (doc: Y.Doc, kind: Kind): void => fromServer(doc, breaks[kind].make);
