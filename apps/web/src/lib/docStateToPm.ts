// One stored document state (a Yjs v1 update) as ProseMirror JSON. The walk mirrors the server's
// crates/achilles-docs/src/convert.rs: a shape it does not describe is an error, never a skipped
// child. The codec then applies the server's link, image, depth and table rules.
import * as Y from 'yjs';
import { loadDocCodec, type PmNode, type YAny, type YNode } from './docCodec';

/** `MAX_DEPTH` of convert.rs. A top-level block is at depth 1. */
const MAX_DEPTH = 64;

type Run = Extract<YNode, { kind: 'text' }>['runs'][number];

function unsupported(): never {
  throw new Error('The document holds a node that is not plain Yjs XML.');
}

function checkDepth(depth: number): void {
  if (depth > MAX_DEPTH) throw new Error('The document is nested too deep.');
}

/** A plain value of an attribute or a format. A shared type or a buffer is not one. */
function toYAny(value: unknown, depth: number): YAny {
  checkDepth(depth);
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') return value;
  if (typeof value === 'bigint') return Number(value);
  if (Array.isArray(value)) return value.map((item) => toYAny(item, depth + 1));
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return unsupported();
  return toRecord(value as Record<string, unknown>, depth + 1);
}

function toRecord(values: Record<string, unknown>, depth: number): Record<string, YAny> {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, toYAny(value, depth)]));
}

/** The nodes of one XmlText: a text node per stretch of runs, with each embedded element between them. */
function textNodes(text: Y.XmlText, depth: number): YNode[] {
  checkDepth(depth);
  if (Object.keys(text.getAttributes()).length > 0) return unsupported();
  const nodes: YNode[] = [];
  let runs: Run[] = [];
  let scalarEmbed = false;
  let length = 0;
  const flush = () => {
    if (runs.length > 0) nodes.push({ kind: 'text', runs });
    runs = [];
  };
  for (const chunk of text.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[]) {
    const { insert } = chunk;
    if (typeof insert === 'string') {
      length += insert.length;
      runs.push({ text: insert, format: toRecord(chunk.attributes ?? {}, depth + 1) });
      continue;
    }
    length += 1;
    if (insert instanceof Y.XmlElement) {
      flush();
      nodes.push(element(insert, depth + 1));
    } else if (insert instanceof Y.AbstractType) {
      return unsupported();
    } else {
      scalarEmbed = true;
    }
  }
  // The delta leaves some kinds of content out, so a shorter sum means something went unseen.
  if (length !== text.length) return unsupported();
  if (scalarEmbed) return [{ kind: 'embed' }];
  flush();
  // An empty XmlText is still one node, as the server counts it.
  return nodes.length > 0 ? nodes : [{ kind: 'text', runs: [] }];
}

function element(node: Y.XmlElement, depth: number): YNode {
  checkDepth(depth);
  const attrs = toRecord(node.getAttributes() as Record<string, unknown>, depth);
  const children = childrenOf(node).flatMap((child) =>
    child instanceof Y.XmlText ? textNodes(child, depth + 1) : [childNode(child, depth + 1)],
  );
  return { kind: 'element', name: node.nodeName, attrs, children };
}

/** Every child, or an error when the node holds content that is no child. */
function childrenOf(node: Y.XmlElement | Y.XmlFragment): unknown[] {
  const children: unknown[] = node.toArray();
  return children.length === node.length ? children : unsupported();
}

function childNode(child: unknown, depth: number): YNode {
  checkDepth(depth);
  if (child instanceof Y.XmlElement) return element(child, depth);
  if (child instanceof Y.XmlText) {
    const nodes = textNodes(child, depth);
    return nodes.length === 1 ? nodes[0] : unsupported();
  }
  return unsupported();
}

export function yChildToNode(child: unknown, depth = 1): YNode {
  return childNode(child, depth);
}

/** The root fragment's children in the codec's neutral tree. Throws on bytes that do not decode. */
function toYNodes(state: Uint8Array): YNode[] {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    // Parts that wait for items the state does not carry: these bytes are not a whole document.
    if (doc.store.pendingStructs !== null || doc.store.pendingDs !== null) {
      throw new Error('The document state is incomplete.');
    }
    return childrenOf(doc.getXmlFragment('default')).map((child) => childNode(child, 1));
  } finally {
    doc.destroy();
  }
}

/** The document a state holds, as the server would read it. */
export async function docStateToPm(state: Uint8Array): Promise<PmNode> {
  const nodes = toYNodes(state);
  const codec = await loadDocCodec();
  return codec.yToPm(nodes);
}
