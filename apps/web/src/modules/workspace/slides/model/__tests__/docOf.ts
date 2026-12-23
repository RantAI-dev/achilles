// A document written as plain data, so that a case can be read by another reader too.
import * as Y from 'yjs';

export type Value = unknown;
/** Text, marked text, or one of the two elements of a paragraph. */
export type Item = string | [text: string, marks: Record<string, Value>] | { el: string };
export interface ParagraphData { attrs?: Record<string, Value>; content?: Item[] }
export interface DocData {
  settings?: Record<string, Value>;
  images?: Record<string, Value>;
  pages: Record<string, Record<string, Value>>;
}

export function paragraphOf(data: ParagraphData): Y.XmlElement {
  const element = new Y.XmlElement('paragraph');
  for (const [key, value] of Object.entries(data.attrs ?? {})) element.setAttribute(key, value as string);
  const children: (Y.XmlElement | Y.XmlText)[] = [];
  let text: Y.XmlText | null = null;
  let length = 0;
  for (const item of data.content ?? []) {
    if (typeof item === 'object' && !Array.isArray(item)) {
      children.push(new Y.XmlElement(item.el));
      text = null;
      continue;
    }
    const [run, marks] = typeof item === 'string' ? [item, {}] : item;
    if (!text) {
      children.push((text = new Y.XmlText()));
      length = 0;
    }
    // The marks are named each time, or the text before would hand its own on.
    text.insert(length, run, { bold: null, italic: null, color: null, size: null, font: null, link: null, underline: null, strike: null, ...marks });
    length += run.length;
  }
  element.insert(0, children);
  return element;
}

export function bodyOf(paragraphs: readonly ParagraphData[] = [{}]): Y.XmlFragment {
  const body = new Y.XmlFragment();
  body.insert(0, paragraphs.map(paragraphOf));
  return body;
}

/** A shared Map with the plain values of `data`; `shared` makes the values of the keys that hold shared types. */
export function mapOf(data: Record<string, Value>, shared: Record<string, (value: never) => Value> = {}): Y.Map<unknown> {
  const map = new Y.Map<unknown>();
  for (const [key, value] of Object.entries(data)) map.set(key, shared[key] ? shared[key](value as never) : value);
  return map;
}

const each = (data: Record<string, Record<string, Value>>, make: (value: Record<string, Value>) => Y.Map<unknown>) => {
  const map = new Y.Map<unknown>();
  for (const [key, value] of Object.entries(data)) map.set(key, make(value));
  return map;
};

export const cellOf = (data: Record<string, Value>) => mapOf({ body: [{}], ...data }, { body: bodyOf });
export const elementOf = (data: Record<string, Value>) => {
  const words = data.kind === 'text' || data.kind === 'shape';
  return mapOf(words ? { body: [{}], ...data } : data, {
    body: bodyOf,
    rows: (rows: Record<string, Record<string, Value>>) => each(rows, mapOf),
    cols: (cols: Record<string, Record<string, Value>>) => each(cols, mapOf),
    cells: (cells: Record<string, Record<string, Value>>) => each(cells, cellOf),
  });
};

export const pageOf = (data: Record<string, Value>) =>
  mapOf({ elements: {}, ...(data.type === 'slide' ? { notes: [{}] } : {}), ...data }, {
    elements: (elements: Record<string, Record<string, Value>>) => each(elements, elementOf),
    notes: bodyOf,
  });

export function docOf(data: DocData): Y.Doc {
  const doc = new Y.Doc();
  doc.transact(() => {
    for (const [key, value] of Object.entries(data.settings ?? {})) doc.getMap('settings').set(key, value);
    for (const [key, value] of Object.entries(data.images ?? {})) doc.getMap('images').set(key, value);
    for (const [key, value] of Object.entries(data.pages)) doc.getMap('pages').set(key, pageOf(value));
  });
  return doc;
}

/** The same document again, as another client. */
export function copyOf(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return copy;
}
