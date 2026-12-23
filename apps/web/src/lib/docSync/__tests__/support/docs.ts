// Small helpers over a document in the XML shape of crates/achilles-doc-codec/doc-schema.v1.json.
import * as Y from 'yjs';
import type { PmNode } from '../../../docCodec';

export const ROOT = 'default';

export const fragmentOf = (doc: Y.Doc): Y.XmlFragment => doc.getXmlFragment(ROOT);

export function paragraph(value: string): Y.XmlElement {
  const element = new Y.XmlElement('paragraph');
  const run = new Y.XmlText();
  run.insert(0, value);
  element.insert(0, [run]);
  return element;
}

/** Every XmlText under `node`, in document order. */
export function textsUnder(node: Y.XmlFragment | Y.XmlElement): Y.XmlText[] {
  return node.toArray().flatMap((child) => {
    if (child instanceof Y.XmlText) return [child];
    return child instanceof Y.XmlElement ? textsUnder(child) : [];
  });
}

export const plainText = (value: Y.XmlText): string =>
  (value.toDelta() as { insert: unknown }[]).map((part) => (typeof part.insert === 'string' ? part.insert : '')).join('');

export const blockText = (block: unknown): string => textsUnder(block as Y.XmlElement).map(plainText).join('');

/** One line per top-level block. */
export const linesOf = (doc: Y.Doc): string[] => fragmentOf(doc).toArray().map(blockText);

export function addParagraph(doc: Y.Doc, value: string, origin?: unknown): void {
  doc.transact(() => fragmentOf(doc).push([paragraph(value)]), origin);
}

export function textAt(doc: Y.Doc, block: number): Y.XmlText {
  return textsUnder(fragmentOf(doc).get(block) as Y.XmlElement)[0];
}

export function append(doc: Y.Doc, block: number, value: string, origin?: unknown): void {
  doc.transact(() => {
    const target = textAt(doc, block);
    target.insert(target.length, value);
  }, origin);
}

export function removeBlock(doc: Y.Doc, block: number): void {
  doc.transact(() => fragmentOf(doc).delete(block, 1));
}

/** The text of blocks in ProseMirror JSON, one string per block. */
export function pmLines(blocks: PmNode[]): string[] {
  const read = (node: PmNode): string => (node.text ?? '') + (node.content ?? []).map(read).join('');
  return blocks.map(read);
}

/** The bytes the document emits for changes made here, in order. */
export function ownUpdates(doc: Y.Doc, serverOrigin: symbol): Uint8Array[] {
  const out: Uint8Array[] = [];
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== serverOrigin) out.push(update.slice());
  });
  return out;
}
