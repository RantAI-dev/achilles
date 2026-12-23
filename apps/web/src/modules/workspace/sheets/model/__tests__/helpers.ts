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
