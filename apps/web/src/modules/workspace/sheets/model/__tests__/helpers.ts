// What the write tests share: opening a model, and measuring every update against rule W4.
import * as Y from 'yjs';
import { SHEET_SEED } from '../seed';
import { itemsHeld } from '../plan';
import { createSheetModel } from '../sheetModel';
import type { ActionResult, ActionReturn, SheetModel, SheetModelOptions } from '../types';

export function open(options: Partial<SheetModelOptions> = {}, doc = new Y.Doc()): { doc: Y.Doc; model: SheetModel } {
  const model = createSheetModel(doc, { editable: () => true, pause: () => Promise.resolve(), ...options });
  return { doc, model };
}

/** A document that holds the seed already. */
export function seededDoc(clientId?: number): Y.Doc {
  const doc = new Y.Doc();
  if (clientId !== undefined) doc.clientID = clientId;
  Y.applyUpdate(doc, SHEET_SEED, 'remote');
  return doc;
}

/** What another person does, in their own page, brought back into this document. */
export async function other(doc: Y.Doc, act: (model: SheetModel) => unknown): Promise<void> {
  const replica = new Y.Doc();
  Y.applyUpdate(replica, Y.encodeStateAsUpdate(doc));
  const { model } = open({}, replica);
  await act(model);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(replica, Y.encodeStateVector(doc)), 'remote');
}

export async function done(result: ActionReturn): Promise<ActionResult> {
  const settled = await result;
  if (!('done' in settled)) throw new Error(`not done: ${JSON.stringify(settled)}`);
  return settled;
}

export interface Measure {
  updates: number;
  /** New blocks, without first writes of a map key, plus deleted items, of the largest update. */
  items: number;
  bytes: number;
  /** The most items of any list an update wrote to. */
  list: number;
}

/** Measures every update this document makes from now on. */
export function measure(doc: Y.Doc): Measure {
  const found: Measure = { updates: 0, items: 0, bytes: 0, list: 0 };
  doc.on('afterTransaction', (transaction: Y.Transaction) => {
    for (const type of transaction.changed.keys()) {
      if (type instanceof Y.Array) found.list = Math.max(found.list, itemsHeld(type));
    }
  });
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin === 'remote') return;
    const { structs, ds } = Y.decodeUpdate(update);
    const blocks = structs.filter((struct) => {
      const item = struct as { parentSub?: string | null; origin?: unknown };
      return !(item.parentSub && !item.origin);
    }).length;
    let deleted = 0;
    for (const ranges of ds.clients.values()) for (const range of ranges) deleted += range.len;
    found.updates += 1;
    found.items = Math.max(found.items, blocks + deleted);
    found.bytes = Math.max(found.bytes, update.byteLength);
  });
  return found;
}

/**
 * A sheet `big` as an import could have written it: one batch of `rows` row ids, ids `q1`, `q2` and
 * so on, and two columns `k1`, `k2`.
 */
export function importedDoc(rows: number): Y.Doc {
  const source = new Y.Doc();
  source.clientID = 2;
  Y.applyUpdate(source, SHEET_SEED);
  const sheet = new Y.Map<unknown>();
  source.getMap('sheets').set('big', sheet);
  for (const key of ['rows', 'cols', 'deletedRows', 'deletedCols', 'rowProps', 'colProps', 'cells', 'cellStyles']) {
    sheet.set(key, new Y.Array());
  }
  sheet.set('merges', new Y.Map());
  const batchOf = (ids: string[]) => Y.Array.from(ids);
  (sheet.get('rows') as Y.Array<unknown>).push([batchOf(Array.from({ length: rows }, (_, i) => `q${i + 1}`))]);
  (sheet.get('cols') as Y.Array<unknown>).push([batchOf(['k1', 'k2'])]);
  sheet.set('name', 'Big');
  source.getArray('order').push(['big']);
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(source), 'remote');
  return doc;
}

export interface Batches {
  /** The live items of the longest batch. */
  longest: number;
  /** The most ids one batch holds itself. */
  ids: number;
  /** The most levels of batches inside a batch. */
  deepest: number;
}

export function batchesOf(doc: Y.Doc, sheet: string, list: 'rows' | 'cols'): Batches {
  const found: Batches = { longest: 0, ids: 0, deepest: 0 };
  const walk = (batch: Y.Array<unknown>, level: number) => {
    found.longest = Math.max(found.longest, batch.length);
    found.deepest = Math.max(found.deepest, level);
    found.ids = Math.max(found.ids, batch.toArray().filter((item) => typeof item === 'string').length);
    for (const item of batch.toArray()) if (item instanceof Y.Array) walk(item, level + 1);
  };
  const root = doc.getMap<Y.Map<unknown>>('sheets').get(sheet)?.get(list) as Y.Array<Y.Array<unknown>>;
  for (const batch of root.toArray()) walk(batch, 0);
  return found;
}
