// The rules of a Doc: its one root is `default`, and every top-level block an update touched is
// judged by the committed codec.
//
// Deliberate differences from the server's live check (`check_attr` with `Strictness::Local`,
// crates/achilles-doc-codec/src/cv.rs):
// - `content_mismatch`, `mark_excluded`, and `bad_attr` for `width`, `height`, `colwidth`, and
//   `rowspan` are allowed here because `validateDoc` is stricter than the server's live check and
//   browsers emit fractional sizes during normal editing.
// - Size limits (`text_too_long`, `table_too_large`, `too_many_nodes`) are those of `validateDoc`,
//   half of the server's live limits.
import * as Y from 'yjs';
import { DocCodecError, type DocCodec, loadDocCodec, type PmNode, type YNode } from '../lib/docCodec';
import { yChildToNode } from '../lib/docStateToPm';
import { createServerDoc, type DocumentCheck, type DocumentRules, type RulesContext } from './documentRules';
import { isPlainObject } from './handlers/chatShared';

const REFUSED_KINDS: ReadonlySet<string> = new Set([
  'unknown_node',
  'unknown_mark',
  'unknown_attr',
  'missing_attr',
  'child_not_allowed',
  'mark_not_allowed',
  'too_deep',
  'too_many_nodes',
  'text_too_long',
  'table_too_large',
  'url_not_allowed',
  'bad_blob_ref',
]);

const ALLOWED_BAD_ATTRS: ReadonlySet<string> = new Set(['width', 'height', 'colwidth', 'rowspan']);
const BLOB_SRC_RE = /^\/v1\/blobs\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function toMarks(format: Record<string, unknown>): NonNullable<PmNode['marks']> {
  const marks: NonNullable<PmNode['marks']> = [];
  for (const [type, rawAttrs] of Object.entries(format)) {
    if (isPlainObject(rawAttrs) && Object.keys(rawAttrs).length > 0) {
      marks.push({ type, attrs: rawAttrs });
    } else {
      marks.push({ type });
    }
  }
  return marks;
}

function yNodeToPmNodes(node: YNode, blobAllowed?: (blobId: string) => boolean): { nodes: PmNode[]; refusal: string | null } {
  if (node.kind === 'embed') {
    return { nodes: [], refusal: 'invalid_xml' };
  }
  if (node.kind === 'text') {
    const out: PmNode[] = [];
    for (const run of node.runs) {
      if (run.text.length === 0) continue;
      const marks = toMarks(run.format);
      out.push(marks.length > 0 ? { type: 'text', text: run.text, marks } : { type: 'text', text: run.text });
    }
    return { nodes: out, refusal: null };
  }
  const content: PmNode[] = [];
  for (const child of node.children) {
    const converted = yNodeToPmNodes(child, blobAllowed);
    if (converted.refusal !== null) return { nodes: [], refusal: converted.refusal };
    content.push(...converted.nodes);
  }
  if (blobAllowed && node.name === 'image' && typeof node.attrs.src === 'string') {
    const match = BLOB_SRC_RE.exec(node.attrs.src);
    if (match && !blobAllowed(match[1].toLowerCase())) {
      return { nodes: [], refusal: 'bad_blob_ref' };
    }
  }
  const pm: PmNode = { type: node.name };
  if (Object.keys(node.attrs).length > 0) pm.attrs = node.attrs;
  if (content.length > 0) pm.content = content;
  return { nodes: [pm], refusal: null };
}

/** The `validateDoc` kind, or another reason, that refuses one of `blocks`; null when all are taken. */
export function refusalIn(
  codec: DocCodec,
  blocks: (Y.XmlElement | Y.XmlText)[],
  blobAllowed?: (blobId: string) => boolean,
): string | null {
  if (blocks.length === 0) return null;
  const content: PmNode[] = [];
  for (const block of blocks) {
    let tree: YNode;
    try {
      tree = yChildToNode(block, 1);
    } catch {
      return 'invalid_xml';
    }
    const converted = yNodeToPmNodes(tree, blobAllowed);
    if (converted.refusal !== null) return converted.refusal;
    content.push(...converted.nodes);
  }
  let violations;
  try {
    violations = codec.validateDoc({ type: 'doc', content });
  } catch (err) {
    return err instanceof DocCodecError ? err.code : 'invalid_request';
  }
  for (const violation of violations) {
    const { type, attr } = violation.kind;
    if (REFUSED_KINDS.has(type)) return type;
    if (type === 'bad_attr' && (!attr || !ALLOWED_BAD_ATTRS.has(attr))) return type;
  }
  return null;
}

function recordTouched(fragment: Y.XmlFragment, events: Y.YEvent<Y.AbstractType<unknown>>[], touched: Set<number>): void {
  for (const event of events) {
    if (event.path.length > 0 && typeof event.path[0] === 'number') {
      touched.add(event.path[0]);
    } else if (event.target === fragment) {
      let index = 0;
      for (const op of event.changes.delta) {
        if (typeof op.retain === 'number') {
          index += op.retain;
        } else if (op.insert !== undefined) {
          const count = Array.isArray(op.insert) ? op.insert.length : 1;
          for (let i = 0; i < count; i += 1) touched.add(index + i);
          index += count;
        }
      }
    }
  }
}

function openDocCheck(codec: DocCodec, doc: Y.Doc, { blobAllowed }: RulesContext): DocumentCheck {
  const scratch = createServerDoc();
  Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc));
  let touched = new Set<number>();
  const fragment = scratch.getXmlFragment('default');
  fragment.observeDeep((events) => recordTouched(fragment, events, touched));
  return {
    takes(update) {
      touched = new Set<number>();
      Y.applyUpdate(scratch, update, 'check');
      if (scratch.store.pendingStructs !== null || scratch.store.pendingDs !== null) return false;
      for (const key of scratch.share.keys()) {
        if (key !== 'default') return false;
      }
      const root = scratch.share.get('default');
      // A key set on the root touches no block, so it is looked for by itself.
      if (root !== undefined && (!(root instanceof Y.XmlFragment) || root._map.size > 0)) return false;
      if (!root || touched.size === 0) return true;
      const all = root.toArray();
      if (all.length !== root.length) return false;
      const blocks: Y.XmlElement[] = [];
      for (const index of touched) {
        if (index < 0 || index >= all.length) continue;
        const block = all[index];
        // Only elements sit at the top; an empty text would convert to nothing and pass.
        if (!(block instanceof Y.XmlElement)) return false;
        blocks.push(block);
      }
      return refusalIn(codec, blocks, blobAllowed) === null;
    },
    destroy: () => scratch.destroy(),
  };
}

export async function loadDocRules(): Promise<DocumentRules> {
  const codec = await loadDocCodec();
  return { open: (doc, context) => openDocCheck(codec, doc, context) };
}
