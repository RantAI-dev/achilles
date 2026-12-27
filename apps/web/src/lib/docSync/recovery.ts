// The work of a person that did not reach the server, offered back as blocks.
import * as Y from 'yjs';
import type { PmNode } from '../docCodec';
import type { RecoveryCopy, TouchedReader } from './types';

const ROOT_FRAGMENT = 'default';
const MARK_ORDER = ['link', 'bold', 'italic', 'strike', 'underline', 'code'];
const markRank = new Map(MARK_ORDER.map((name, i) => [name, i]));

function clonePlain(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(clonePlain);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = clonePlain(v);
  }
  return out;
}

function marksFromFormat(format: Record<string, unknown> | undefined): PmNode['marks'] | undefined {
  if (!format) return undefined;
  const entries = Object.entries(format).filter(([, value]) => value !== null && value !== undefined && value !== false);
  if (entries.length === 0) return undefined;
  entries.sort(([a], [b]) => {
    const ra = markRank.get(a) ?? MARK_ORDER.length;
    const rb = markRank.get(b) ?? MARK_ORDER.length;
    return ra !== rb ? ra - rb : a.localeCompare(b);
  });
  return entries.map(([type, value]) => {
    if (value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0) {
      return { type, attrs: clonePlain(value) as Record<string, unknown> };
    }
    return { type };
  });
}

function xmlTextToPm(text: Y.XmlText): PmNode[] {
  const out: PmNode[] = [];
  for (const chunk of text.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[]) {
    if (typeof chunk.insert === 'string') {
      if (chunk.insert.length === 0) continue;
      const node: PmNode = { type: 'text', text: chunk.insert };
      const marks = marksFromFormat(chunk.attributes);
      if (marks) node.marks = marks;
      out.push(node);
    } else if (chunk.insert instanceof Y.XmlElement) {
      out.push(elementToPm(chunk.insert));
    }
  }
  return out;
}

function elementToPm(element: Y.XmlElement): PmNode {
  const node: PmNode = { type: element.nodeName };
  const attrs = element.getAttributes() as Record<string, unknown>;
  if (Object.keys(attrs).length > 0) {
    node.attrs = clonePlain(attrs) as Record<string, unknown>;
  }
  const content: PmNode[] = [];
  for (const child of element.toArray()) {
    if (child instanceof Y.XmlElement) {
      content.push(elementToPm(child));
    } else if (child instanceof Y.XmlText) {
      content.push(...xmlTextToPm(child));
    }
  }
  if (content.length > 0) node.content = content;
  return node;
}

export function blocksToPm(blocks: readonly Y.XmlElement[]): PmNode[] {
  return blocks.map(elementToPm);
}

type YDeleteSet = ReturnType<typeof Y.createDeleteSetFromStructStore>;

/** `ranges` is sorted and merged, as `createDeleteSetFromStructStore` makes it. */
function isRangeDeleted(freshDs: YDeleteSet, client: number, start: number, len: number): boolean {
  if (len <= 0) return true;
  const ranges = freshDs.clients.get(client) ?? [];
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (ranges[mid].clock + ranges[mid].len <= start) low = mid + 1;
    else high = mid;
  }
  const range = ranges[low];
  return range !== undefined && range.clock <= start && range.clock + range.len >= start + len;
}

/** Reads `freshDoc` here, once, so comparing thousands of queued changes does not freeze the page. */
function savedCheck(freshDoc: Y.Doc): (update: Uint8Array) => { inserts: boolean; deletes: boolean } {
  const stateVector = Y.decodeStateVector(Y.encodeStateVector(freshDoc));
  const freshDs = Y.createDeleteSetFromStructStore(freshDoc.store);
  return (update) => {
    const { structs, ds } = Y.decodeUpdate(update);
    const inserts = structs.every(
      (struct) => struct instanceof Y.Skip || struct.id.clock + struct.length <= (stateVector.get(struct.id.client) ?? 0),
    );
    const deletes = [...ds.clients].every(([client, ranges]) =>
      ranges.every((range) => isRangeDeleted(freshDs, client, range.clock, range.len)),
    );
    return { inserts, deletes };
  };
}

export function isSaved(update: Uint8Array, freshDoc: Y.Doc): { inserts: boolean; deletes: boolean } {
  return savedCheck(freshDoc)(update);
}

function updateHasDeletions(update: Uint8Array): boolean {
  const { ds } = Y.decodeUpdate(update);
  for (const ranges of ds.clients.values()) {
    for (const range of ranges) {
      if (range.len > 0) return true;
    }
  }
  return false;
}

function topBlockOf(root: Y.XmlFragment, item: Y.Item): Y.XmlElement | null {
  let current: Y.Item | null = item;
  while (current !== null) {
    if (current.parent === root) {
      if (current.deleted) return null;
      if (current.content instanceof Y.ContentType && current.content.type instanceof Y.XmlElement) {
        return current.content.type;
      }
      return null;
    }
    if (current.parent instanceof Y.AbstractType) {
      current = current.parent._item;
    } else {
      return null;
    }
  }
  return null;
}

/** What `find` gives for the items of `doc` that any insert or delete in `updates` names. */
export function touchedBy<T>(doc: Y.Doc, updates: readonly Uint8Array[], find: (item: Y.Item) => T | null): Set<T> {
  const touched = new Set<T>();

  const recordRange = (client: number, clock: number, len: number) => {
    if (len <= 0) return;
    const structs = doc.store.clients.get(client);
    if (!structs || structs.length === 0) return;
    let idx = Y.findIndexSS(structs, clock);
    const end = clock + len;
    while (idx < structs.length) {
      const struct = structs[idx];
      idx += 1;
      if (struct.id.clock >= end) break;
      if (struct instanceof Y.Item) {
        const found = find(struct);
        if (found !== null) touched.add(found);
      }
    }
  };

  for (const update of updates) {
    const { structs, ds } = Y.decodeUpdate(update);
    for (const struct of structs) {
      if (struct instanceof Y.Skip) continue;
      recordRange(struct.id.client, struct.id.clock, struct.length);
    }
    for (const [client, ranges] of ds.clients) {
      for (const range of ranges) {
        recordRange(client, range.clock, range.len);
      }
    }
  }

  return touched;
}

/** Live top-level blocks in `doc` touched by any insert or delete in `updates`, in document order. */
export function touchedBlocks(doc: Y.Doc, updates: readonly Uint8Array[]): Y.XmlElement[] {
  const root = doc.getXmlFragment(ROOT_FRAGMENT);
  const touched = touchedBy(doc, updates, (item) => topBlockOf(root, item));
  if (touched.size === 0) return [];
  const ordered: Y.XmlElement[] = [];
  for (const child of root.toArray()) {
    if (child instanceof Y.XmlElement && touched.has(child)) {
      ordered.push(child);
    }
  }
  return ordered;
}

/** `failed` says that something may be missing from `blocks`. */
export type ReadUnsaved = (doc: Y.Doc, updates: readonly Uint8Array[]) => { blocks: PmNode[]; failed: boolean };

const readText: ReadUnsaved = (doc, updates) => ({ blocks: blocksToPm(touchedBlocks(doc, updates)), failed: false });

/**
 * A session's reader of unsaved work: the document's own, or the one for text. A reader of its own
 * that fails must lose nothing it gave before, so the blocks it last read well stand in.
 */
export function unsavedReader(own?: TouchedReader): { read: ReadUnsaved; forget(): void } {
  if (!own) return { read: readText, forget: () => {} };
  let kept: PmNode[] = [];
  const read: ReadUnsaved = (doc, updates) => {
    try {
      const blocks: unknown = own(doc, updates);
      if (Array.isArray(blocks)) return { blocks: (kept = blocks as PmNode[]), failed: false };
    } catch {
      // Answered below, as a result that is no list of blocks is.
    }
    return { blocks: kept, failed: true };
  };
  return { read, forget: () => void (kept = []) };
}

export function buildRecovery(
  oldDoc: Y.Doc,
  updates: readonly Uint8Array[],
  freshDoc: Y.Doc | null,
  read: ReadUnsaved = readText,
): RecoveryCopy | null {
  if (updates.length === 0) return null;
  const missing: Uint8Array[] = [];
  let deletionsLost = false;
  const check = freshDoc === null ? null : savedCheck(freshDoc);

  for (const update of updates) {
    if (check === null) {
      missing.push(update);
      if (updateHasDeletions(update)) deletionsLost = true;
      continue;
    }
    const saved = check(update);
    if (!saved.inserts || !saved.deletes) missing.push(update);
    if (!saved.deletes) deletionsLost = true;
  }

  if (missing.length === 0 && !deletionsLost) return null;
  const { blocks, failed } = read(oldDoc, missing);
  return { blocks, deletionsLost: deletionsLost || failed };
}

export function buildUnsentCopy(
  doc: Y.Doc,
  updates: readonly Uint8Array[],
  read: ReadUnsaved = readText,
): RecoveryCopy | null {
  if (updates.length === 0) return null;
  let deletionsLost = false;
  for (const update of updates) {
    if (updateHasDeletions(update)) {
      deletionsLost = true;
      break;
    }
  }
  const { blocks, failed } = read(doc, updates);
  return { blocks, deletionsLost: deletionsLost || failed };
}

export function mergeRecovery(existing: RecoveryCopy | null, incoming: RecoveryCopy | null): RecoveryCopy | null {
  if (incoming === null) return existing;
  if (existing === null) return incoming;
  return {
    blocks: [...existing.blocks, ...incoming.blocks],
    deletionsLost: existing.deletionsLost || incoming.deletionsLost,
  };
}
