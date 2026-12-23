// The mirror of one axis list: a tree of batches that counts live ids per batch, so a change costs
// work in proportion to the batches it touches, not to the axis.
import * as Y from 'yjs';
import { MAX_BATCH_LEVELS } from './limits';
import type { Reach } from './types';

interface Node {
  type: Y.Array<unknown>;
  parent: Node | null;
  /** 0 for a batch of the list, one more for each batch inside; the list itself is -1. */
  level: number;
  /** Its place in the parent's items. */
  at: number;
  items: (string | Node)[];
  /** The first place of each id held directly. */
  first: Map<string, number>;
  /** Live ids in items `0..=i`; null until it is counted again. */
  live: Int32Array | null;
}

interface Flagged {
  ids: string[];
  level: number;
  /** The batches inside this one, which go with it. */
  inner: Y.Array<unknown>[];
}

/** The ids of a batched list of ids, with each held id counted: deleted ids are a set of these. */
export class IdSet {
  private readonly batches = new Map<Y.Array<unknown>, Flagged>();
  private top: Y.Array<unknown>[] = [];
  private readonly counts = new Map<string, number>();
  private listed: string[] | null = null;
  /** Items held, repeats included. */
  items = 0;

  constructor(
    private readonly root: Y.Array<unknown>,
    private readonly adopt: (type: Y.Array<unknown>) => void,
    private readonly flipped: (id: string) => void,
  ) {
    adopt(root);
    this.refresh(root);
  }

  has(id: string): boolean {
    return this.counts.has(id);
  }

  holds(type: Y.Array<unknown>): boolean {
    return type === this.root || this.batches.has(type);
  }

  list(): string[] {
    this.listed ??= [...this.counts.keys()];
    return this.listed;
  }

  refresh(type: Y.Array<unknown>): void {
    if (type !== this.root) {
      const held = this.batches.get(type);
      if (held) this.read(type, held.level);
      return;
    }
    const top = type.toArray().filter((batch): batch is Y.Array<unknown> => batch instanceof Y.Array);
    const present = new Set(top);
    for (const gone of this.top) if (!present.has(gone)) this.drop(gone);
    this.top = top;
    for (const batch of top) if (!this.batches.has(batch)) this.read(batch, 0);
  }

  private read(type: Y.Array<unknown>, level: number): void {
    const old = this.batches.get(type);
    if (!old) this.adopt(type);
    const ids: string[] = [];
    const inner: Y.Array<unknown>[] = [];
    this.batches.set(type, { ids, level, inner });
    for (const item of type.toArray()) {
      if (typeof item === 'string') ids.push(item);
      // Only `rows` and `cols` may nest, but reading a nested batch here costs nothing.
      else if (item instanceof Y.Array && level < MAX_BATCH_LEVELS) {
        inner.push(item);
        if (!this.batches.has(item)) this.read(item, level + 1);
      }
    }
    if (old) {
      const kept = new Set(inner);
      for (const gone of old.inner) if (!kept.has(gone)) this.drop(gone);
    }
    this.recount(old?.ids ?? [], ids);
  }

  private drop(type: Y.Array<unknown>): void {
    const held = this.batches.get(type);
    if (!held) return;
    this.batches.delete(type);
    for (const inner of held.inner) this.drop(inner);
    this.recount(held.ids, []);
  }

  /** A batch that held `old` holds `ids` now. */
  private recount(old: readonly string[], ids: readonly string[]): void {
    this.items += ids.length - old.length;
    const delta = new Map<string, number>();
    for (const id of old) delta.set(id, (delta.get(id) ?? 0) - 1);
    for (const id of ids) delta.set(id, (delta.get(id) ?? 0) + 1);
    for (const [id, change] of delta) {
      if (change === 0) continue;
      const before = this.counts.get(id) ?? 0;
      const now = before + change;
      if (now > 0) this.counts.set(id, now);
      else this.counts.delete(id);
      if (before > 0 !== now > 0) {
        this.listed = null;
        this.flipped(id);
      }
    }
  }
}

export class AxisTree {
  private readonly nodes = new Map<Y.Array<unknown>, Node>();
  /** The nodes that hold an id; more than one only when the list repeats it. */
  private readonly holders = new Map<string, Node | Node[]>();
  private readonly root: Node;
  readonly deleted: IdSet;
  private listed: string[] | null = null;
  /** Items held, deleted and repeated ids included: what the limits count. */
  items = 0;

  constructor(
    list: Y.Array<unknown>,
    deletedList: Y.Array<unknown>,
    private readonly adopt: (type: Y.Array<unknown>) => void,
    adoptDeleted: (type: Y.Array<unknown>) => void,
  ) {
    // The set reports flips while it loads; no node exists yet, so there is nothing to mark.
    this.root = this.node(list, null);
    this.deleted = new IdSet(deletedList, adoptDeleted, (id) => this.marked(id));
    this.read(this.root);
  }

  /** The number of live ids. */
  get count(): number {
    const live = this.counted(this.root);
    return live.length === 0 ? 0 : live[live.length - 1];
  }

  holds(type: Y.Array<unknown>): boolean {
    return this.nodes.has(type);
  }

  refresh(type: Y.Array<unknown>): void {
    const node = this.nodes.get(type);
    if (node) this.read(node);
  }

  /** The id of the `n`-th live row or column, from 1. */
  at(n: number): string | undefined {
    if (!Number.isInteger(n) || n < 1 || n > this.count) return undefined;
    let node = this.root;
    let rest = n;
    for (;;) {
      const live = this.counted(node);
      let low = 0;
      let high = live.length - 1;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (live[middle] >= rest) high = middle;
        else low = middle + 1;
      }
      if (low > 0) rest -= live[low - 1];
      const item = node.items[low];
      if (typeof item === 'string') return item;
      node = item;
    }
  }

  reach(id: string): Reach | null {
    let node = this.primary(id);
    if (!node) return null;
    const index = node.first.get(id) as number;
    let live = this.counted(node);
    let through = live[index];
    let before = index > 0 ? live[index - 1] : 0;
    while (node.parent) {
      live = this.counted(node.parent);
      const offset: number = node.at > 0 ? live[node.at - 1] : 0;
      before += offset;
      through += offset;
      node = node.parent;
    }
    return { before, through };
  }

  /** The number of a live id, else null. */
  numberOf(id: string): number | null {
    const reach = this.reach(id);
    return reach && reach.through > reach.before ? reach.through : null;
  }

  /** Every id once, in list order, deleted ones included. */
  list(): string[] {
    if (!this.listed) {
      const out: string[] = [];
      const walk = (node: Node) => {
        node.items.forEach((item, index) => {
          if (typeof item !== 'string') walk(item);
          else if (node.first.get(item) === index && this.primary(item) === node) out.push(item);
        });
      };
      walk(this.root);
      this.listed = out;
    }
    return this.listed;
  }

  /** The batch that holds an id, and its place in it: where a neighbour of the id is written. */
  place(id: string): { batch: Y.Array<unknown>; index: number } | null {
    const node = this.primary(id);
    return node ? { batch: node.type, index: node.first.get(id) as number } : null;
  }

  private node(type: Y.Array<unknown>, parent: Node | null): Node {
    const node: Node = { type, parent, level: parent ? parent.level + 1 : -1, at: 0, items: [], first: new Map(), live: null };
    this.nodes.set(type, node);
    this.adopt(type);
    return node;
  }

  private read(node: Node): void {
    const before = node.first;
    let strings = 0;
    for (const item of node.items) if (typeof item === 'string') strings += 1;
    this.items -= strings;
    const kept = new Set<Node>();
    const first = new Map<string, number>();
    const items: (string | Node)[] = [];
    for (const item of node.type.toArray()) {
      if (typeof item === 'string') {
        if (!first.has(item)) first.set(item, items.length);
        items.push(item);
        this.items += 1;
      } else if (item instanceof Y.Array && node.level < MAX_BATCH_LEVELS) {
        let child = this.nodes.get(item);
        if (!child) {
          child = this.node(item, node);
          this.read(child);
        }
        child.at = items.length;
        kept.add(child);
        items.push(child);
      }
    }
    for (const old of node.items) if (typeof old !== 'string' && !kept.has(old)) this.drop(old);
    node.items = items;
    node.first = first;
    for (const id of before.keys()) if (!first.has(id)) this.unhold(id, node);
    for (const id of first.keys()) {
      if (!before.has(id)) this.hold(id, node);
      // Its first place here may have passed a batch that holds it too, whose count then changes.
      else if (Array.isArray(this.holders.get(id))) this.marked(id);
    }
    this.dirty(node);
  }

  private drop(node: Node): void {
    for (const item of node.items) {
      if (typeof item === 'string') this.items -= 1;
      else this.drop(item);
    }
    for (const id of node.first.keys()) this.unhold(id, node);
    this.nodes.delete(node.type);
  }

  private hold(id: string, node: Node): void {
    const held = this.holders.get(id);
    if (!held) this.holders.set(id, node);
    else {
      this.holders.set(id, Array.isArray(held) ? [...held, node] : [held, node]);
      this.marked(id);
    }
  }

  private unhold(id: string, node: Node): void {
    const held = this.holders.get(id);
    if (held === node) this.holders.delete(id);
    else if (Array.isArray(held)) {
      const rest = held.filter((other) => other !== node);
      this.holders.set(id, rest.length === 1 ? rest[0] : rest);
      this.marked(id);
    }
  }

  private marked(id: string): void {
    const held = this.holders.get(id);
    if (Array.isArray(held)) for (const node of held) this.dirty(node);
    else if (held) this.dirty(held);
  }

  private dirty(node: Node | null): void {
    this.listed = null;
    for (let at = node; at; at = at.parent) at.live = null;
  }

  /** The holder that comes first in the list (rule R1). */
  private primary(id: string): Node | undefined {
    const held = this.holders.get(id);
    if (!Array.isArray(held)) return held;
    const path = (node: Node): number[] => {
      const out = [node.first.get(id) as number];
      for (let at = node; at.parent; at = at.parent) out.unshift(at.at);
      return out;
    };
    const earlier = (a: Node, b: Node): Node => {
      const left = path(a);
      const right = path(b);
      const i = left.findIndex((value, index) => value !== right[index]);
      return left[i] < right[i] ? a : b;
    };
    return held.reduce(earlier);
  }

  private counted(node: Node): Int32Array {
    if (node.live) return node.live;
    const live = new Int32Array(node.items.length);
    let sum = 0;
    node.items.forEach((item, index) => {
      if (typeof item !== 'string') {
        const inner = this.counted(item);
        sum += inner.length === 0 ? 0 : inner[inner.length - 1];
      } else if (!this.deleted.has(item) && node.first.get(item) === index && this.primary(item) === node) sum += 1;
      live[index] = sum;
    });
    node.live = live;
    return live;
  }
}
