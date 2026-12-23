// What the demo refuses in a top-level block an update touched, judged by the committed codec.
//
// Deliberate differences from the server's live check (`check_attr` with `Strictness::Local`,
// crates/achilles-doc-codec/src/cv.rs):
// - `content_mismatch`, `mark_excluded`, and `bad_attr` for `width`, `height`, `colwidth`, and
//   `rowspan` are allowed here because `validateDoc` is stricter than the server's live check and
//   browsers emit fractional sizes during normal editing.
// - Size limits (`text_too_long`, `table_too_large`, `too_many_nodes`) are those of `validateDoc`,
//   half of the server's live limits.
import type * as Y from 'yjs';
import { DocCodecError, type DocCodec, type PmNode, type YNode } from '../lib/docCodec';
import { yChildToNode } from '../lib/docStateToPm';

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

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
