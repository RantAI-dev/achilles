// The mirror of one entry list: per batch what it holds, and per key the value that wins.
import * as Y from 'yjs';

interface Batch<V> {
  type: Y.Array<unknown>;
  /** Its place in the list. */
  order: number;
  own: Map<string, V>;
  /** The earlier values of a key this batch holds more than once. */
  repeats: Map<string, V[]>;
  size: number;
}

/** The keys by row id and by column id. */
export interface LineKeys {
  rows: Map<string, Set<string>>;
  cols: Map<string, Set<string>>;
}

/** Equal as plain data. */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const left = Object.entries(a);
  return left.length === Object.keys(b).length && left.every(([key, value]) => same(value, (b as Record<string, unknown>)[key]));
}

export class EntryList<V> {
  /** The winning value of each key (rule R1). */
  readonly values = new Map<string, V>();
  /** Items held, repeated keys included: what the limits count. */
  items = 0;
  private readonly batches = new Map<Y.Array<unknown>, Batch<V>>();
  private readonly holders = new Map<string, Batch<V> | Batch<V>[]>();
  private readonly dirty = new Set<string>();
  readonly lines: LineKeys | null;

  constructor(
    private readonly root: Y.Array<unknown>,
    private readonly adopt: (type: Y.Array<unknown>) => void,
    byLine = false,
  ) {
    this.lines = byLine ? { rows: new Map(), cols: new Map() } : null;
    adopt(root);
    this.refresh(root);
    this.settle();
  }

  holds(type: Y.Array<unknown>): boolean {
    return type === this.root || this.batches.has(type);
  }

  /** Reads a batch, or the list of batches, again. `settle` then gives what changed. */
  refresh(type: Y.Array<unknown>): void {
    if (type !== this.root) {
      const batch = this.batches.get(type);
      if (batch) this.read(batch);
      return;
    }
    const present = new Set<Y.Array<unknown>>();
    let order = 0;
    for (const item of type.toArray()) {
      if (!(item instanceof Y.Array)) continue;
      present.add(item);
      let batch = this.batches.get(item);
      if (!batch) {
        batch = { type: item, order, own: new Map(), repeats: new Map(), size: 0 };
        this.batches.set(item, batch);
        this.adopt(item);
        this.read(batch);
      }
      batch.order = order;
      order += 1;
    }
    for (const [gone, batch] of this.batches) {
      if (present.has(gone)) continue;
      this.items -= batch.size;
      for (const key of batch.own.keys()) {
        this.unhold(key, batch);
        this.dirty.add(key);
      }
      this.batches.delete(gone);
    }
  }

  /** The keys whose winning value changed since the last call, with the new value. */
  settle(): [string, V | null][] {
    const changes: [string, V | null][] = [];
    for (const key of this.dirty) {
      const held = this.holders.get(key);
      let winner = Array.isArray(held) ? held[0] : held;
      if (Array.isArray(held)) for (const batch of held) if (winner && batch.order > winner.order) winner = batch;
      const value = winner?.own.get(key);
      const before = this.values.get(key);
      if (value === undefined) {
        if (before === undefined) continue;
        this.values.delete(key);
        this.index(key, false);
        changes.push([key, null]);
      } else if (!same(before, value)) {
        this.values.set(key, value);
        if (before === undefined) this.index(key, true);
        changes.push([key, value]);
      }
    }
    this.dirty.clear();
    return changes;
  }

  /** The batches that hold a key, in list order. */
  holding(key: string): Y.Array<unknown>[] {
    return this.held(key).map((batch) => batch.type);
  }

  /** How many entries a key has: writers who were offline each leave one. */
  count(key: string): number {
    return this.held(key).reduce((sum, batch) => sum + 1 + (batch.repeats.get(key)?.length ?? 0), 0);
  }

  /** The values of the entries of a key, in the order they are read, one at a time. */
  *entries(key: string): IterableIterator<V> {
    for (const batch of this.held(key)) {
      yield* batch.repeats.get(key) ?? [];
      yield batch.own.get(key) as V;
    }
  }

  private held(key: string): Batch<V>[] {
    const held = this.holders.get(key);
    if (!held) return [];
    return Array.isArray(held) ? [...held].sort((a, b) => a.order - b.order) : [held];
  }

  /** The batch that new entries go to: the one that is last in the list. */
  last(): Y.Array<unknown> | undefined {
    return this.root.length > 0 ? (this.root.get(this.root.length - 1) as Y.Array<unknown>) : undefined;
  }

  private read(batch: Batch<V>): void {
    const own = new Map<string, V>();
    const repeats = new Map<string, V[]>();
    const items = batch.type.toArray() as unknown[];
    for (const item of items) {
      // Only a damaged document holds another item: it is not read.
      if (!Array.isArray(item) || typeof item[0] !== 'string' || item[1] === null || item[1] === undefined) continue;
      const key = item[0];
      const earlier = own.get(key);
      if (earlier !== undefined) {
        const list = repeats.get(key);
        if (list) list.push(earlier);
        else repeats.set(key, [earlier]);
      }
      own.set(key, item[1] as V);
    }
    this.items += items.length - batch.size;
    batch.size = items.length;
    for (const [key, value] of batch.own) {
      if (!own.has(key)) {
        this.unhold(key, batch);
        this.dirty.add(key);
      } else if (own.get(key) !== value) this.dirty.add(key);
    }
    for (const key of own.keys()) {
      if (batch.own.has(key)) continue;
      this.hold(key, batch);
      this.dirty.add(key);
    }
    batch.own = own;
    batch.repeats = repeats;
  }

  private hold(key: string, batch: Batch<V>): void {
    const held = this.holders.get(key);
    if (!held) this.holders.set(key, batch);
    else this.holders.set(key, Array.isArray(held) ? [...held, batch] : [held, batch]);
  }

  private unhold(key: string, batch: Batch<V>): void {
    const held = this.holders.get(key);
    if (held === batch) this.holders.delete(key);
    else if (Array.isArray(held)) {
      const rest = held.filter((other) => other !== batch);
      this.holders.set(key, rest.length === 1 ? rest[0] : rest);
    }
  }

  private index(key: string, add: boolean): void {
    if (!this.lines) return;
    const split = key.indexOf(':');
    const sides = [
      [this.lines.rows, key.slice(0, split)],
      [this.lines.cols, key.slice(split + 1)],
    ] as const;
    for (const [side, line] of sides) {
      let keys = side.get(line);
      if (add) {
        if (!keys) side.set(line, (keys = new Set()));
        keys.add(key);
      } else {
        keys?.delete(key);
        if (keys?.size === 0) side.delete(line);
      }
    }
  }
}
