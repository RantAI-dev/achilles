// The rules of a Sheet (docs/sheets.md, crates/achilles-sheets), judged on what one update added and
// deleted, so that an edit costs by its own size and not by the sheet's. The counts behind the limits
// are read once, when the check opens, and then kept by difference.
//
// What the server checks and the demo leaves out:
// - the cost of an update (4413)
// - the 16 MiB of a whole document (1009); the socket's frame limit holds one update to 1 MiB
// - a plain map that names one key twice, which reads as one key here
// - a stored document is taken as it is, not checked again when it is opened
// The server estimates the Yjs blocks and recounts; the demo counts those its copy holds.
import * as Y from 'yjs';
import { SHEET_SEED } from '../modules/workspace/sheets/model/seed';
import { createServerDoc, type DocumentCheck, type DocumentRules } from './documentRules';
import { Counts, grewPast } from './sheetCounts';
import { NESTED, rootsOf, Schema, type Type } from './sheetSchema';

const MAX_BLOCKS = 500_000;
/** Writes the seed and nothing after it, so that two clients that seed at once send the same items. */
const SEED_CLIENT = 1;

type Struct = Y.Item | Y.GC;

interface Change {
  /** The blocks the update added to the document, the older first for each client. */
  added: Struct[];
  deleted: Y.Item[];
  before: Map<number, number>;
}

function changeOf(transaction: Y.Transaction): Change {
  const added: Struct[] = [];
  for (const [client, end] of transaction.afterState) {
    const from = transaction.beforeState.get(client) ?? 0;
    if (end <= from) continue;
    const structs = transaction.doc.store.clients.get(client) as Struct[];
    let first = structs.length;
    while (first > 0 && structs[first - 1].id.clock >= from) first -= 1;
    for (let at = first; at < structs.length; at += 1) added.push(structs[at]);
  }
  const deleted: Y.Item[] = [];
  Y.iterateDeletedStructs(transaction, transaction.deleteSet, (struct) => {
    if (struct instanceof Y.Item) deleted.push(struct);
  });
  return { added, deleted, before: transaction.beforeState };
}

/**
 * Whether a map entry of several values stays in part. The server refuses it, as the entry's later
 * removal would leave the rest. It is read from the update: applied, its halves look like two writes.
 */
function leavesValues(update: Uint8Array, { added, before }: Change): boolean {
  const at = new Map(added.map((struct) => [`${struct.id.client}:${struct.id.clock}`, struct]));
  return Y.decodeUpdate(update).structs.some((struct) => {
    if (!(struct instanceof Y.Item) || !(struct.content instanceof Y.ContentAny) || struct.length < 2) return false;
    const { client, clock } = struct.id;
    let next = Math.max(clock, before.get(client) ?? 0);
    while (next < clock + struct.length) {
      const item = at.get(`${client}:${next}`);
      if (!(item instanceof Y.Item) || item.parentSub === null) return false;
      if (!item.deleted) return true;
      next += item.length;
    }
    return false;
  });
}

/** Judges the new blocks. Gives what to count, or null when one of them has no place. */
function judge(schema: Schema, counts: Counts, { added, deleted }: Change) {
  const types = new Set<Type>();
  const nested = new Map<Type, number>();
  const sheets = new Map<string, Y.Map<unknown>>();
  const fresh = new Set<Struct>(added);
  for (const struct of added) {
    // A collected block: a client never deletes structure, so it never writes into a deleted type.
    if (!(struct instanceof Y.Item)) return null;
    const place = schema.placeOf(struct);
    if (!place) return null;
    const parent = struct.parent as Type;
    types.add(parent);
    const { content } = struct;
    if (content instanceof Y.ContentType) {
      const type = content.type as unknown as Type;
      const node = schema.nodeOf(type);
      if (!node || place.at === 'value') return null;
      types.add(type);
      if (node.at === 'sheet') {
        const id = struct.parentSub!;
        if (counts.sheetIds.has(id) || sheets.has(id)) return null;
        sheets.set(id, type as unknown as Y.Map<unknown>);
      } else if (node.at === 'batch') {
        if (node.level > 0) nested.set(parent, (nested.get(parent) ?? 0) + 1);
      } else if (!fresh.has(parent._item!)) {
        // Nested types come only with their sheet.
        return null;
      }
    } else if (place.at === 'types') {
      return null;
    } else if (content instanceof Y.ContentAny) {
      if (!content.arr.every(place.rule)) return null;
    } else if (!(content instanceof Y.ContentDeleted)) {
      return null;
    }
  }
  for (const sheet of sheets.values()) {
    if (!NESTED.every((name) => sheet._map.get(name)?.content instanceof Y.ContentType)) return null;
  }
  // No delete holds structure, stored or made by this update.
  if (deleted.some((item) => item.content instanceof Y.ContentType)) return null;
  for (const item of deleted) types.add(item.parent as Type);
  return { types, nested, sheets: [...sheets.keys()] };
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, at) => byte === b[at]);

const blocksOf = (doc: Y.Doc) => [...doc.store.clients.values()].reduce((sum, structs) => sum + structs.length, 0);

function openSheetCheck(doc: Y.Doc, maxBlocks: number): DocumentCheck {
  // Without collection, a deleted item keeps what it held, which is judged as any other.
  const scratch = createServerDoc({ gc: false });
  const schema = new Schema(rootsOf(scratch));
  Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc));
  const counts = new Counts(schema);
  let blocks = blocksOf(scratch);
  let change: Change | null = null;
  scratch.on('afterTransaction', (transaction: Y.Transaction) => {
    change = changeOf(transaction);
  });
  return {
    takes(update) {
      const empty = scratch.store.clients.size === 0;
      // An empty sheet takes the seed as its first content, and nothing else.
      if (empty && !sameBytes(update, SHEET_SEED)) return false;
      change = null;
      Y.applyUpdate(scratch, update, 'check');
      if (scratch.store.pendingStructs !== null || scratch.store.pendingDs !== null) return false;
      // The listener above has set it; an update that adds and deletes nothing leaves it empty.
      const made = change as Change | null;
      if (!made) return true;
      if (!empty && made.added.some((struct) => struct.id.client === SEED_CLIENT)) return false;
      const touched = judge(schema, counts, made);
      if (!touched || leavesValues(update, made) || counts.take(touched)) return false;
      const before = blocks;
      blocks = blocksOf(scratch);
      return !grewPast(before, blocks, maxBlocks);
    },
    destroy: () => scratch.destroy(),
  };
}

/** `maxBlocks` is for the tests, which reach the block limit with a small document. */
export const sheetRulesWith = ({ maxBlocks }: { maxBlocks: number }): DocumentRules => ({
  open: (doc) => openSheetCheck(doc, maxBlocks),
});

export const sheetRules: DocumentRules = sheetRulesWith({ maxBlocks: MAX_BLOCKS });
