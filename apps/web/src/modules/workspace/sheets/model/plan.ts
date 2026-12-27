// The one planner of writes. An action is a list of steps; this turns them into transactions that
// stay within the numbers of rule W4, undo included, and keeps the structure out of undo (W2).
import * as Y from 'yjs';
import type { BookMirror } from './bookMirror';
import type { EntryList } from './entryList';
import { BATCH_ENTRIES, BATCH_IDS, BATCH_ITEMS_WITH_DELETED, TRANSACTION_BYTES, TRANSACTION_ITEMS } from './limits';
import { type Adds, type Counted, full } from './room';
import type { EntryKind, SheetMirror } from './sheetMirror';
import type { Refusal } from './types';

export type Write = [key: string, value: unknown];

/** Writes that belong together. `taken` is called once they are pending, in the order asked. */
export interface Group {
  writes: readonly (readonly [list: EntryKind, key: string, value: unknown])[];
  taken(): void;
}

export type Step =
  /**
   * Writing rule W1; a `null` value clears its key. A step holds each key once. A key for which
   * `when` says no at its turn is left as it is.
   */
  | { kind: 'entries'; sheet: string; list: EntryKind; writes: Write[]; when?(key: string): boolean }
  /** Ids appended to a list of deleted ids. */
  | { kind: 'ids'; sheet: string; list: 'deletedRows' | 'deletedCols'; ids: readonly string[] }
  /** What follows goes into another transaction. */
  | { kind: 'break' }
  /** Made outside undo right before the next transaction of writes, without one of its own (W2). */
  | { kind: 'before'; make(): void }
  /**
   * Writes of several keys, in groups that each go into one transaction (W1, `null` clears). The
   * groups of one answer go into one transaction when an empty one takes them all. Else as many as
   * fit, those without writes always, are written and the step is asked again, so that the rest builds on what others wrote
   * meanwhile; no other step comes between. `now` reads an entry as it will be once what is pending
   * is written; a key written again counts once. An answer names a key once.
   */
  | {
      kind: 'together';
      sheet: string;
      /** What this counts to in the progress. */
      size: number;
      ask(now: (list: EntryKind, key: string) => unknown): Iterable<Group>;
    }
  /** One piece of a transaction: `items` new blocks and deleted items, `bytes` of new or old content. */
  | {
      kind: 'work';
      tracked: boolean;
      items: number;
      bytes: number;
      adds?: Adds;
      when?(): boolean;
      /** Why the batch it writes to cannot take it any more. */
      room?(): Refusal | null;
      /** The batches it fills, made outside undo right before it, so that none stays empty (W2). */
      structure?(): void;
      run(): void;
    };

const COUNTED: Record<EntryKind, Counted> = { cells: 'cells', cellStyles: 'cellStyles', rowProps: 'props', colProps: 'props' };

export interface Origins {
  tracked: unknown;
  structure: unknown;
}

/** The items a list holds, deleted ones included. */
export function itemsHeld(list: { _start: Y.Item | null }): number {
  let held = 0;
  for (let item = list._start; item; item = item.right) held += item.length;
  return held;
}

const encoder = new TextEncoder();
/** About the bytes a value takes in an update. */
export const bytesOf = (value: unknown): number => encoder.encode(JSON.stringify(value)).length;

/**
 * What a write of a key does with the entries it has now. When one transaction cannot delete them
 * all, `older` of the oldest go first, and the newest, which reads, stays. `bytes` is what an undo
 * of the deletes puts back. It reads no more entries than one transaction takes.
 */
function deletable(list: EntryList<unknown>, key: string): { older: number; bytes: number } {
  let count = 0;
  let bytes = 0;
  let last = 0;
  for (const value of list.entries(key)) {
    const size = key.length + bytesOf(value);
    if (count > 0 && (count === TRANSACTION_ITEMS || bytes + size > TRANSACTION_BYTES)) return { older: count, bytes };
    count += 1;
    bytes += size;
    last = size;
  }
  return count < TRANSACTION_ITEMS ? { older: 0, bytes } : { older: count - 1, bytes: bytes - last };
}

interface Target {
  batch: Y.Array<unknown>;
  room: number;
}

/** What a group adds to a transaction. */
interface Cost {
  items: number;
  bytes: number;
  oldBytes: number;
}

/** A key with more entries than one transaction may delete. */
interface Long {
  list: EntryList<unknown>;
  key: string;
  older: number;
  bytes: number;
}

/** The writes of one transaction to one batched list. */
interface ListWrites {
  root: Y.Array<unknown>;
  /** The most live items of a batch, and the most with the deleted ones. */
  room: number;
  held: number;
  /** For an entry list, the batches that hold a key now. */
  holding?: (key: string) => Y.Array<unknown>[];
  /** For an entry list, by key: `null` only deletes. For an id list, each id by itself. */
  writes: Map<string, unknown>;
}

/** What goes into the next transaction. */
class Pending {
  readonly lists = new Map<string, ListWrites>();
  readonly work: (() => void)[] = [];
  readonly structure: (() => void)[] = [];
  readonly rooms: (() => Refusal | null)[] = [];
  /** The entries this transaction adds to each count, less those it takes away. */
  readonly added = new Map<Counted, number>();
  tracked = true;
  items = 0;
  bytes = 0;
  oldBytes = 0;

  count(what: Counted, more: number): void {
    this.added.set(what, (this.added.get(what) ?? 0) + more);
  }

  get empty(): boolean {
    return this.work.length === 0 && this.lists.size === 0;
  }

  fits(tracked: boolean, items: number, bytes: number, oldBytes: number): boolean {
    if (this.empty) return true;
    return (
      tracked === this.tracked &&
      this.items + items <= TRANSACTION_ITEMS &&
      this.bytes + bytes <= TRANSACTION_BYTES &&
      this.oldBytes + oldBytes <= TRANSACTION_BYTES
    );
  }

  add(tracked: boolean, items: number, bytes: number, oldBytes: number): void {
    this.tracked = tracked;
    this.items += items;
    this.bytes += bytes;
    this.oldBytes += oldBytes;
  }
}

/** Deletes the items of a batch that `gone` names, from the end and a run at a time. */
function deleteWhere(batch: Y.Array<unknown>, gone: (key: string) => boolean): void {
  const items = batch.toArray();
  const marked = items.map((item) => Array.isArray(item) && gone(item[0] as string));
  let end = -1;
  for (let i = items.length - 1; i >= -1; i -= 1) {
    const goes = i >= 0 && marked[i];
    if (goes && end < 0) end = i;
    else if (!goes && end >= 0) {
      batch.delete(i + 1, end - i);
      end = -1;
    }
  }
}

/** Deletes the first `count` entries of a key: never the one that reads, which comes last. */
function deleteOldest(batches: readonly Y.Array<unknown>[], key: string, count: number): void {
  let left = count;
  for (const batch of batches) {
    deleteWhere(batch, (held) => {
      if (held !== key || left === 0) return false;
      left -= 1;
      return true;
    });
    if (left === 0) return;
  }
}

/** Deletes every entry of the written keys that the list holds now (W1). */
function deleteKeys({ holding, writes }: ListWrites): void {
  if (!holding) return;
  const batches = new Map<Y.Array<unknown>, Set<string>>();
  for (const key of writes.keys()) {
    for (const batch of holding(key)) {
      const keys = batches.get(batch);
      if (keys) keys.add(key);
      else batches.set(batch, new Set([key]));
    }
  }
  for (const [batch, keys] of batches) deleteWhere(batch, (key) => keys.has(key));
}

/** What a list gets appended: entries, or ids. */
function values({ holding, writes }: ListWrites): unknown[] {
  return holding ? [...writes].filter(([, value]) => value !== null) : [...writes.keys()];
}

/** The batches that take the appended values, new ones included; those are still to be inserted. */
function targetsFor(list: ListWrites): { targets: Target[]; fresh: Y.Array<unknown>[] } {
  let count = values(list).length;
  const targets: Target[] = [];
  const fresh: Y.Array<unknown>[] = [];
  if (count === 0) return { targets, fresh };
  const { root } = list;
  const last = root.length > 0 ? (root.get(root.length - 1) as Y.Array<unknown>) : null;
  if (last) {
    const room = Math.min(list.room - last.length, list.held - itemsHeld(last));
    if (room > 0) {
      targets.push({ batch: last, room });
      count -= room;
    }
  }
  for (; count > 0; count -= list.room) {
    const batch = new Y.Array<unknown>();
    fresh.push(batch);
    targets.push({ batch, room: list.room });
  }
  return { targets, fresh };
}

function append(list: ListWrites, targets: Target[]): void {
  const added = values(list);
  let done = 0;
  for (const { batch, room } of targets) {
    const part = added.slice(done, done + room);
    if (part.length > 0) batch.push(part);
    done += part.length;
  }
}

/** Writes what is pending: first the new batches, outside undo, then the entries and the work. */
function commit(doc: Y.Doc, pending: Pending, origins: Origins, around: () => void): void {
  if (!pending.tracked) {
    doc.transact(() => pending.work.forEach((run) => run()), origins.structure);
    return;
  }
  const lists = [...pending.lists.values()].map((list) => ({ list, ...targetsFor(list) }));
  if (pending.structure.length > 0 || lists.some(({ fresh }) => fresh.length > 0)) {
    doc.transact(() => {
      for (const make of pending.structure) make();
      for (const { list, fresh } of lists) if (fresh.length > 0) list.root.push(fresh);
    }, origins.structure);
  }
  around();
  doc.transact(() => {
    for (const { list } of lists) deleteKeys(list);
    for (const { list, targets } of lists) append(list, targets);
    for (const run of pending.work) run();
  }, origins.tracked);
  around();
}

/** `waiting` gives what the pending transaction writes to a list already. */
function costOf(sheet: SheetMirror, waiting: (kind: EntryKind) => Map<string, unknown> | undefined, writes: Group['writes']): Cost | Long {
  const sizeAs = (key: string, value: unknown) => (value === null ? 0 : key.length + bytesOf(value));
  const cost = { items: 0, bytes: 0, oldBytes: 0 };
  for (const [kind, key, value] of writes) {
    const list: EntryList<unknown> = sheet[kind];
    // What it deletes is counted already; only the new entry changes.
    if (waiting(kind)?.has(key)) {
      const before = waiting(kind)?.get(key);
      cost.items += (value === null ? 0 : 1) - (before === null ? 0 : 1);
      cost.bytes += sizeAs(key, value) - sizeAs(key, before);
      continue;
    }
    const old = deletable(list, key);
    if (old.older > 0) return { list, key, ...old };
    cost.items += list.count(key) + (value === null ? 0 : 1);
    cost.bytes += sizeAs(key, value);
    cost.oldBytes += old.bytes;
  }
  return cost;
}

/** About how many items the steps insert and delete, to tell a large action from a small one. */
export function sizeOf(steps: readonly Step[]): number {
  return steps.reduce((sum, step) => {
    if (step.kind === 'break' || step.kind === 'before') return sum;
    if (step.kind === 'work') return sum + step.items;
    if (step.kind === 'together') return sum + step.size;
    return sum + (step.kind === 'ids' ? step.ids.length : step.writes.length);
  }, 0);
}

/**
 * Runs the steps, one transaction for each `next`, and gives the items done so far. It yields only
 * when another transaction follows, and returns why it wrote no further when a limit has been filled
 * in the meantime. `around` is called before and after each tracked transaction.
 */
export function* transactions(
  doc: Y.Doc,
  book: BookMirror,
  steps: readonly Step[],
  origins: Origins,
  around: () => void,
): Generator<number, Refusal | void> {
  let pending = new Pending();
  let done = 0;
  let taken = 0;
  /** A transaction was written, and the caller has not had its turn since. */
  let written = false;
  let committed = false;
  const flush = (): Refusal | null => {
    if (pending.empty) return null;
    // What was checked when the action started still holds for the first.
    if (committed) {
      for (const [what, more] of pending.added) {
        const reason = full(book, what, more);
        if (reason) return reason;
      }
      for (const room of pending.rooms) {
        const reason = room();
        if (reason) return reason;
      }
    }
    commit(doc, pending, origins, around);
    pending = new Pending();
    done = taken;
    written = true;
    committed = true;
    return null;
  };
  const turn = function* () {
    if (!written) return;
    written = false;
    yield done;
  };
  const listFor = (sheetId: string, kind: EntryKind | 'deletedRows' | 'deletedCols'): ListWrites | null => {
    const id = `${sheetId}/${kind}`;
    let target = pending.lists.get(id);
    if (target) return target;
    const sheet = book.all.get(sheetId);
    if (!sheet) return null;
    const root = sheet.map.get(kind) as Y.Array<unknown>;
    target =
      kind === 'deletedRows' || kind === 'deletedCols'
        ? { root, room: BATCH_IDS, held: BATCH_IDS, writes: new Map() }
        : { root, room: BATCH_ENTRIES, held: BATCH_ITEMS_WITH_DELETED, holding: (key) => sheet[kind].holding(key), writes: new Map() };
    pending.lists.set(id, target);
    return target;
  };
  /** A key with more entries than one transaction may delete loses the older ones first. */
  const trim = (list: EntryList<unknown>, key: string, older: number, oldBytes: number): void => {
    if (!pending.empty) return;
    const batches = list.holding(key);
    pending.add(true, older, 0, oldBytes);
    pending.work.push(() => deleteOldest(batches, key, older));
  };
  for (const step of steps) {
    if (step.kind === 'break') {
      const stopped = flush();
      if (stopped) return stopped;
      continue;
    }
    if (step.kind === 'before') {
      pending.structure.push(step.make);
      continue;
    }
    // Structure goes first, so that an entry step finds the sheet it is made for.
    const early = !pending.tracked && step.kind !== 'work' ? flush() : null;
    if (early) return early;
    if (step.kind === 'work') {
      const stopped = pending.fits(step.tracked, step.items, step.bytes, 0) ? null : flush();
      if (stopped) return stopped;
      yield* turn();
      if (step.when && !step.when()) continue;
      pending.add(step.tracked, step.items, step.bytes, 0);
      for (const [what, more] of step.adds ?? []) pending.count(what, more);
      if (step.room) pending.rooms.push(step.room);
      if (step.structure) pending.structure.push(step.structure);
      pending.work.push(() => step.run());
      taken += step.items;
      continue;
    }
    if (step.kind === 'together') {
      for (;;) {
        yield* turn();
        const sheet = book.all.get(step.sheet);
        if (!sheet) break;
        const waiting = (kind: EntryKind) => pending.lists.get(`${step.sheet}/${kind}`)?.writes;
        const now = (kind: EntryKind, key: string) =>
          waiting(kind)?.has(key) ? (waiting(kind)?.get(key) ?? undefined) : sheet[kind].values.get(key);
        const alone = pending.empty;
        const groups: Group[] = [];
        const sum = { items: 0, bytes: 0, oldBytes: 0 };
        let long: Long | undefined;
        let over = false;
        for (const group of step.ask(now)) {
          const cost = costOf(sheet, waiting, group.writes);
          if ('older' in cost) {
            long = cost;
            break;
          }
          const within =
            pending.items + sum.items + cost.items <= TRANSACTION_ITEMS &&
            pending.bytes + sum.bytes + cost.bytes <= TRANSACTION_BYTES &&
            pending.oldBytes + sum.oldBytes + cost.oldBytes <= TRANSACTION_BYTES;
          // A group that writes nothing always fits. One that no transaction takes within its numbers
          // goes alone.
          if (group.writes.length > 0 && !within && (!alone || groups.some((one) => one.writes.length > 0))) {
            over = true;
            break;
          }
          sum.items += cost.items;
          sum.bytes += cost.bytes;
          sum.oldBytes += cost.oldBytes;
          groups.push(group);
        }
        // Behind other writes nothing of this answer goes; it may fit a transaction of its own.
        if (long || (over && !alone)) {
          if (long) trim(long.list, long.key, long.older, long.bytes);
          const stopped = flush();
          if (stopped) return stopped;
          continue;
        }
        if (groups.some((group) => group.writes.length > 0)) pending.add(true, sum.items, sum.bytes, sum.oldBytes);
        for (const { writes, taken: accepted } of groups) {
          for (const [kind, key, value] of writes) {
            const had = waiting(kind)?.has(key) ? (waiting(kind)?.get(key) === null ? 0 : 1) : sheet[kind].count(key);
            pending.count(COUNTED[kind], (value === null ? 0 : 1) - had);
            listFor(step.sheet, kind)?.writes.set(key, value);
          }
          accepted();
        }
        if (!over) break;
        const stopped = flush();
        if (stopped) return stopped;
      }
      taken += step.size;
      continue;
    }
    if (step.kind === 'ids') {
      for (const added of step.ids) {
        const bytes = added.length + 3;
        const stopped = pending.fits(true, 1, bytes, 0) ? null : flush();
        if (stopped) return stopped;
        yield* turn();
        const target = listFor(step.sheet, step.list);
        if (!target) break;
        pending.add(true, 1, bytes, 0);
        pending.count('deletedIds', 1);
        target.writes.set(added, added);
        taken += 1;
      }
      continue;
    }
    for (const [key, value] of step.writes) {
      // Read again after every turn: others may have written during it.
      for (;;) {
        yield* turn();
        const list = book.all.get(step.sheet)?.[step.list];
        if (!list || (step.when && !step.when(key))) break;
        const { older, bytes: oldBytes } = deletable(list, key);
        if (older > 0) {
          trim(list, key, older, oldBytes);
          const stopped = flush();
          if (stopped) return stopped;
          continue;
        }
        const items = list.count(key) + (value === null ? 0 : 1);
        const bytes = value === null ? 0 : key.length + bytesOf(value);
        if (!pending.fits(true, items, bytes, oldBytes)) {
          const stopped = flush();
          if (stopped) return stopped;
          continue;
        }
        pending.add(true, items, bytes, oldBytes);
        pending.count(COUNTED[step.list], (value === null ? 0 : 1) - list.count(key));
        listFor(step.sheet, step.list)?.writes.set(key, value);
        taken += 1;
        break;
      }
    }
  }
  return flush() ?? undefined;
}
