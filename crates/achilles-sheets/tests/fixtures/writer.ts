// The reference writer of a sheet document: the writing rules W1 to W6 of docs/sheets.md on real Yjs.
// gen.ts builds every fixture with it. It never reads through reader.ts, so the two stay independent.

// yjs comes from the web app's install: the repository root has no node_modules.
import * as Y from "../../../../apps/web/node_modules/yjs";

export { Y };

/** The origin of an action the user can undo. */
export const ME = "me";
/** The origin of structure creation (W2): never tracked. */
const STRUCTURE = "structure";
/** The origin of another client's updates. */
const REMOTE = "remote";

export const ENTRY_LISTS = ["rowProps", "colProps", "cells", "cellStyles"] as const;
export const ID_LISTS = ["rows", "cols", "deletedRows", "deletedCols"] as const;
const BATCH_ENTRIES = 256;
const BATCH_IDS = 1000;
const IN_PLACE = 256;
const SPLIT_IDS = 4096;

export type Axis = "rows" | "cols";
type Batch = Y.Array<unknown>;
export type Sheet = Y.Map<unknown>;

/** One client: its document, its undo manager, and the updates its own transactions made. */
export class Client {
  readonly doc = new Y.Doc();
  private readonly undoManager: Y.UndoManager;
  private out: Uint8Array[] = [];

  constructor(clientId: number, initial: Uint8Array[] = []) {
    this.doc.clientID = clientId;
    this.receive(initial);
    this.undoManager = new Y.UndoManager(
      [this.order, this.sheets, this.styles, this.names, this.settings],
      { trackedOrigins: new Set([ME]), captureTimeout: 0 },
    );
    this.doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== REMOTE) this.out.push(update);
    });
  }

  get order(): Y.Array<string> {
    return this.doc.getArray<string>("order");
  }
  get sheets(): Y.Map<Sheet> {
    return this.doc.getMap<Sheet>("sheets");
  }
  get styles(): Y.Map<unknown> {
    return this.doc.getMap("styles");
  }
  get names(): Y.Map<string> {
    return this.doc.getMap<string>("names");
  }
  get settings(): Y.Map<string> {
    return this.doc.getMap<string>("settings");
  }

  /** The updates made since the last call, one for each transaction, in order. */
  drain(): Uint8Array[] {
    const updates = this.out;
    this.out = [];
    return updates;
  }

  receive(updates: Uint8Array[]): void {
    for (const update of updates) Y.applyUpdate(this.doc, update, REMOTE);
  }

  /** One undoable action. */
  act(edit: () => void): void {
    this.doc.transact(edit, ME);
  }

  /** A transaction the undo manager does not track. */
  structure(edit: () => void): void {
    this.doc.transact(edit, STRUCTURE);
  }

  undo(): void {
    if (this.undoManager.undo() === null) throw new Error("nothing to undo");
  }

  redo(): void {
    if (this.undoManager.redo() === null) throw new Error("nothing to redo");
  }

  sheet(id: string): Sheet {
    const sheet = this.sheets.get(id);
    if (!sheet) throw new Error(`no sheet ${id}`);
    return sheet;
  }
}

function list(sheet: Sheet, key: string): Y.Array<Batch> {
  return sheet.get(key) as Y.Array<Batch>;
}

/** Every id of an id list with the batch and index that hold it, nested batches in place. */
function places(batches: Y.Array<Batch>): { batch: Batch; index: number; id: string }[] {
  const out: { batch: Batch; index: number; id: string }[] = [];
  const walk = (batch: Batch) => {
    batch.toArray().forEach((item, index) => {
      if (item instanceof Y.Array) walk(item as Batch);
      else out.push({ batch, index, id: item as string });
    });
  };
  for (const batch of batches.toArray()) walk(batch as Batch);
  return out;
}

export function ids(client: Client, sheetId: string, key: (typeof ID_LISTS)[number]): string[] {
  return places(list(client.sheet(sheetId), key)).map((place) => place.id);
}

/** The last batch with room, or a new one made in its own untracked transaction (W2). */
function tail(client: Client, batches: Y.Array<Batch>, limit: number, incoming = 1): Batch {
  const last = batches.length > 0 ? batches.get(batches.length - 1) : undefined;
  if (last && last.length + incoming <= limit) return last;
  const batch = new Y.Array<unknown>();
  client.structure(() => batches.push([batch]));
  return batch;
}

function deleteKey(batches: Y.Array<Batch>, key: string): void {
  for (const batch of batches.toArray()) {
    for (let index = batch.length - 1; index >= 0; index -= 1) {
      if ((batch.get(index) as [string, unknown])[0] === key) batch.delete(index, 1);
    }
  }
}

/** A new sheet (W2): structure and batches untracked, then its id in `order` as the tracked part. */
export function createSheet(client: Client, id: string, name: string | null, rows: string[], cols: string[]): void {
  const sheet = new Y.Map<unknown>();
  client.structure(() => {
    client.sheets.set(id, sheet);
    for (const key of [...ID_LISTS, ...ENTRY_LISTS]) sheet.set(key, new Y.Array());
    sheet.set("merges", new Y.Map());
  });
  const axes: [Axis, string[]][] = [["rows", rows], ["cols", cols]];
  const batches: [Batch, string[]][] = [];
  client.structure(() => {
    for (const [key, all] of axes) {
      for (let at = 0; at < all.length; at += BATCH_IDS) {
        const batch = new Y.Array<unknown>();
        list(sheet, key).push([batch]);
        batches.push([batch, all.slice(at, at + BATCH_IDS)]);
      }
    }
  });
  client.structure(() => {
    if (name !== null) sheet.set("name", name);
    for (const [batch, part] of batches) batch.push(part);
  });
  client.act(() => client.order.push([id]));
}

/** W1: each key loses every entry the client sees; a value other than `undefined` is appended. */
export function setEntries(client: Client, sheetId: string, key: (typeof ENTRY_LISTS)[number], pairs: [string, unknown][]): void {
  const batches = list(client.sheet(sheetId), key);
  const written = pairs.filter(([, value]) => value !== undefined);
  const batch = written.length > 0 ? tail(client, batches, BATCH_ENTRIES, written.length) : undefined;
  client.act(() => {
    for (const [entry] of pairs) deleteKey(batches, entry);
    if (batch) batch.push(written);
  });
}

export function setCells(client: Client, sheetId: string, cells: Record<string, unknown>): void {
  setEntries(client, sheetId, "cells", Object.entries(cells));
}

/**
 * W5: inserts `added` before the id `before` (at the end when it is null). Up to 256 ids go into the
 * neighbour's batch; more go into new batches of at most 1,000 at that place in it.
 */
export function insertAxis(client: Client, sheetId: string, axis: Axis, before: string | null, added: string[]): void {
  const batches = list(client.sheet(sheetId), axis);
  const all = places(batches);
  const found = before === null ? undefined : all.find((place) => place.id === before);
  if (before !== null && !found) throw new Error(`no id ${before}`);
  const batch = found ? found.batch : tail(client, batches, BATCH_IDS, 0);
  const index = found ? found.index : batch.length;
  if (added.length <= IN_PLACE && batch.length < SPLIT_IDS) {
    client.act(() => batch.insert(index, added));
    return;
  }
  const parts: [Batch, string[]][] = [];
  client.structure(() => {
    for (let at = 0; at < added.length; at += BATCH_IDS) {
      parts.push([new Y.Array<unknown>(), added.slice(at, at + BATCH_IDS)]);
    }
    batch.insert(index, parts.map(([part]) => part));
  });
  client.act(() => {
    for (const [part, partIds] of parts) part.push(partIds);
  });
}

/** D2: flags the ids as deleted and deletes the entries the client sees in them, in one action. */
export function deleteAxis(client: Client, sheetId: string, axis: Axis, removed: string[]): void {
  const sheet = client.sheet(sheetId);
  const flags = list(sheet, axis === "rows" ? "deletedRows" : "deletedCols");
  const flagBatch = tail(client, flags, BATCH_IDS, removed.length);
  const part = axis === "rows" ? 0 : 1;
  const gone = new Set(removed);
  client.act(() => {
    flagBatch.push(removed);
    for (const key of ["cells", "cellStyles"]) {
      for (const batch of list(sheet, key).toArray()) {
        for (let index = batch.length - 1; index >= 0; index -= 1) {
          const [entry] = batch.get(index) as [string, unknown];
          if (gone.has(entry.split(":")[part])) batch.delete(index, 1);
        }
      }
    }
    for (const id of removed) deleteKey(list(sheet, axis === "rows" ? "rowProps" : "colProps"), id);
  });
}

/** W3: the id leaves `order`, and the entries, ids and merges go; no structure is deleted. */
export function deleteSheet(client: Client, sheetId: string): void {
  const sheet = client.sheet(sheetId);
  client.act(() => {
    const at = client.order.toArray().indexOf(sheetId);
    client.order.delete(at, 1);
    for (const key of ENTRY_LISTS) {
      for (const batch of list(sheet, key).toArray()) batch.delete(0, batch.length);
    }
    for (const key of ID_LISTS) {
      for (const { batch, index } of places(list(sheet, key)).reverse()) batch.delete(index, 1);
    }
    const merges = sheet.get("merges") as Y.Map<string>;
    for (const key of [...merges.keys()]) merges.delete(key);
  });
}

export function setMerge(client: Client, sheetId: string, first: string, last: string): void {
  client.act(() => (client.sheet(sheetId).get("merges") as Y.Map<string>).set(first, last));
}

export function setSheetKey(client: Client, sheetId: string, key: string, value: unknown): void {
  client.act(() => client.sheet(sheetId).set(key, value));
}

/** A paste: cells and their styles in one action. */
export function paste(client: Client, sheetId: string, cells: Record<string, unknown>, styles: Record<string, string>): void {
  const writes = [["cells", cells], ["cellStyles", styles]] as const;
  const targets = writes.map(([key, values]) => {
    const batches = list(client.sheet(sheetId), key);
    const pairs = Object.entries(values);
    return { batches, pairs, batch: tail(client, batches, BATCH_ENTRIES, pairs.length) };
  });
  client.act(() => {
    for (const { batches, pairs, batch } of targets) {
      for (const [entry] of pairs) deleteKey(batches, entry);
      batch.push(pairs);
    }
  });
}

/** Appends entries as they are, without W1's delete: the state that concurrent writers leave. */
export function appendRaw(client: Client, sheetId: string, key: (typeof ENTRY_LISTS)[number], pairs: [string, unknown][]): void {
  const batch = tail(client, list(client.sheet(sheetId), key), BATCH_ENTRIES, pairs.length);
  client.act(() => batch.push(pairs));
}

/** Appends ids to an id list without W2 to W5 and without touching entries. */
export function appendIds(client: Client, sheetId: string, key: (typeof ID_LISTS)[number], added: string[]): void {
  const batch = tail(client, list(client.sheet(sheetId), key), BATCH_IDS, added.length);
  client.act(() => batch.push(added));
}
