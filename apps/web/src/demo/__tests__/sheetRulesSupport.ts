// Documents and updates for the tests of the sheet rules, built with Yjs as a client builds them,
// and as raw bytes for what no client writes.
import * as Y from 'yjs';
import { SHEET_SEED } from '../../modules/workspace/sheets/model/seed';
import type { DocumentRules } from '../documentRules';
import { sheetRules } from '../sheetRules';

export const CONTEXT = { blobAllowed: () => false };
export const LISTS = ['rows', 'cols', 'deletedRows', 'deletedCols', 'rowProps', 'colProps', 'cells', 'cellStyles'] as const;
export const NINE = [...LISTS, 'merges'] as const;
export type ListName = (typeof LISTS)[number];
export type Batch = Y.Array<unknown>;
export type Edit = (doc: Y.Doc) => void;

export const sheetsOf = (doc: Y.Doc) => doc.getMap<Y.Map<unknown>>('sheets');
export const sheetOf = (doc: Y.Doc, id = 's1') => sheetsOf(doc).get(id)!;
export const listOf = (doc: Y.Doc, name: string, id = 's1') => sheetOf(doc, id).get(name) as Y.Array<Batch>;
export const batchOf = (doc: Y.Doc, name: string, id = 's1') => listOf(doc, name, id).get(0);

export function copyOf(doc: Y.Doc, client?: number): Y.Doc {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  // After the state: Yjs replaces an id that an applied update already uses.
  if (client !== undefined) copy.clientID = client;
  return copy;
}

/** The update `edit` makes on `doc`, as a client would send it. */
export function change(doc: Y.Doc, edit: Edit): Uint8Array {
  const before = Y.encodeStateVector(doc);
  doc.transact(() => edit(doc));
  return Y.encodeStateAsUpdate(doc, before);
}

export function takes(base: Y.Doc, update: Uint8Array, rules: DocumentRules = sheetRules): boolean {
  const check = rules.open(base, CONTEXT);
  try {
    return check.takes(update);
  } finally {
    check.destroy();
  }
}

export const judged = (base: Y.Doc, edit: Edit): boolean => takes(base, change(copyOf(base), edit));

/** A new sheet with its nine nested types, without `left` and with the wrong type under `wrong`. */
export function addSheet(doc: Y.Doc, id: string, left?: string, wrong?: string): Y.Map<unknown> {
  const sheet = new Y.Map<unknown>();
  sheetsOf(doc).set(id, sheet);
  for (const name of NINE) {
    if (name !== left) sheet.set(name, (name === 'merges') !== (name === wrong) ? new Y.Map() : new Y.Array());
  }
  return sheet;
}

/** The seed with one batch in each entry and deleted list, two cells, a style and a colour. */
export function baseDoc(): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = 5;
  Y.applyUpdate(doc, SHEET_SEED);
  doc.transact(() => {
    for (const name of LISTS.slice(2)) listOf(doc, name).push([new Y.Array()]);
  });
  doc.transact(() => {
    batchOf(doc, 'cells').push([['r1:c1', 1], ['r2:c2', 'x']]);
    doc.getMap('styles').set('st1', { bold: true });
    sheetOf(doc).set('color', '#123456');
  });
  return doc;
}

/** `items` in batches of at most `size`, after the batches `list` has. */
export function fill(list: Y.Array<Batch>, items: readonly unknown[], size = 8_000): void {
  for (let at = 0; at < items.length; at += size) {
    const batch = new Y.Array<unknown>();
    batch.push(items.slice(at, at + size));
    list.push([batch]);
  }
}

export const series = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${i}`);

// ---- Raw updates (Yjs update v1), for shapes that no client writes.

const utf8 = new TextEncoder();
const uint = (value: number): number[] => (value < 128 ? [value] : [(value % 128) + 128, ...uint(Math.floor(value / 128))]);
const str = (value: string): number[] => [...uint(utf8.encode(value).length), ...utf8.encode(value)];
/** An empty map as a plain value. */
export const EMPTY_MAP = [118, 0];
export const textValue = (value: string): number[] => [119, ...str(value)];

export const anyContent = (...values: number[][]) => ({ ref: 8, bytes: [...uint(values.length), ...values.flat()] });
export const ARRAY_CONTENT = { ref: 7, bytes: [0] };

export interface RawItem {
  /** A root's name, or the client and clock of the item whose type holds this one. */
  parent: string | [number, number];
  key?: string;
  content: { ref: number; bytes: number[] };
}

/** One update of `client` from `clock`, with no origins; `deleted` are its own `[clock, length]` ranges. */
export function rawUpdate(client: number, clock: number, items: RawItem[], deleted: [number, number][] = []): Uint8Array {
  const structs = items.flatMap(({ parent, key, content }) => [
    content.ref | (key === undefined ? 0 : 0x20),
    ...(typeof parent === 'string' ? [1, ...str(parent)] : [0, ...uint(parent[0]), ...uint(parent[1])]),
    ...(key === undefined ? [] : str(key)),
    ...content.bytes,
  ]);
  const ranges = deleted.length === 0 ? [0] : [1, ...uint(client), ...uint(deleted.length), ...deleted.flatMap(([at, length]) => [...uint(at), ...uint(length)])];
  return Uint8Array.from([1, ...uint(items.length), ...uint(client), ...uint(clock), ...structs, ...ranges]);
}

/** One collected (GC) block of `client` at clock 0. */
export const gcUpdate = (client: number): Uint8Array => Uint8Array.from([1, 1, ...uint(client), 0, 0, 1, 0]);
