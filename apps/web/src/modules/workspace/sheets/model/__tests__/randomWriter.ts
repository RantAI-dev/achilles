// A writer that edits a sheet document through Yjs alone, also in ways a good client would not, so
// that the model's incremental reading meets every shape the document can take.
import * as Y from 'yjs';

export type Random = (below: number) => number;

export function randomOf(seed: number): Random {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296 * below) | 0;
  };
}

type List = Y.Array<unknown>;

/** Deletes a batch of a batched list, which no good client does (W3). */
function dropBatch(list: List, random: Random): (() => void) | null {
  const held = listsOf(list);
  const batch = held[random(held.length)];
  if (!batch) return null;
  const parent = batch.parent as List;
  return () => parent.delete(parent.toArray().indexOf(batch), 1);
}

const listsOf = (list: List): List[] =>
  list.toArray().flatMap((item) => (item instanceof Y.Array ? [item as List, ...listsOf(item as List)] : []));

const idsOf = (list: List): string[] =>
  list.toArray().flatMap((item) => (item instanceof Y.Array ? idsOf(item as List) : [item as string]));

export class Writer {
  readonly doc = new Y.Doc();
  private readonly undoManager: Y.UndoManager;
  private made = 0;
  /** Updates of its own transactions that the other writer has not seen. */
  readonly outbox: Uint8Array[] = [];

  constructor(
    private readonly name: string,
    clientId: number,
    seed: Uint8Array,
  ) {
    this.doc.clientID = clientId;
    Y.applyUpdate(this.doc, seed, 'remote');
    this.undoManager = new Y.UndoManager(
      ['order', 'sheets', 'names', 'settings'].map((root) => (root === 'order' ? this.doc.getArray(root) : this.doc.getMap(root))),
      { trackedOrigins: new Set(['me']), captureTimeout: 0 },
    );
    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== 'remote') this.outbox.push(update);
    });
  }

  receive(update: Uint8Array): void {
    Y.applyUpdate(this.doc, update, 'remote');
  }

  private id(prefix: string): string {
    this.made += 1;
    return `${prefix}${this.name}${this.made}`;
  }

  private sheets(): Y.Map<Y.Map<unknown>> {
    return this.doc.getMap<Y.Map<unknown>>('sheets');
  }

  private act(edit: () => void): void {
    this.doc.transact(edit, 'me');
  }

  private structure(edit: () => void): void {
    this.doc.transact(edit, 'structure');
  }

  private key(sheet: Y.Map<unknown>, random: Random): string {
    const rows = idsOf(sheet.get('rows') as List);
    const cols = idsOf(sheet.get('cols') as List);
    return `${rows[random(rows.length)] ?? 'gone'}:${cols[random(cols.length)] ?? 'gone'}`;
  }

  /** A batch of a batched list, made when there is none or by chance. */
  private batch(list: List, random: Random): List {
    const held = listsOf(list);
    if (held.length > 0 && random(5) > 0) return held[random(held.length)];
    const batch = new Y.Array<unknown>();
    this.structure(() => list.insert(random(list.length + 1), [batch]));
    return batch;
  }

  private setEntry(sheet: Y.Map<unknown>, kind: string, key: string, value: unknown, keep: boolean, random: Random): void {
    const list = sheet.get(kind) as List;
    const tail = list.length > 0 && (list.get(list.length - 1) as List).length < 4 ? (list.get(list.length - 1) as List) : null;
    const batch = value === undefined ? null : (tail ?? this.batch(list, random));
    this.act(() => {
      if (!keep) {
        for (const held of list.toArray() as List[]) {
          for (let i = held.length - 1; i >= 0; i -= 1) if ((held.get(i) as [string])[0] === key) held.delete(i, 1);
        }
      }
      batch?.push([[key, value]]);
    });
  }

  private newSheet(random: Random): void {
    const id = this.id('s');
    const sheet = new Y.Map<unknown>();
    this.structure(() => {
      this.sheets().set(id, sheet);
      for (const key of ['rows', 'cols', 'deletedRows', 'deletedCols', 'rowProps', 'colProps', 'cells', 'cellStyles']) {
        sheet.set(key, new Y.Array());
      }
      sheet.set('merges', new Y.Map());
    });
    const rows = new Y.Array<unknown>();
    const cols = new Y.Array<unknown>();
    this.structure(() => {
      (sheet.get('rows') as List).push([rows]);
      (sheet.get('cols') as List).push([cols]);
    });
    this.structure(() => {
      sheet.set('name', `New ${id}`);
      rows.push(Array.from({ length: 2 + random(4) }, () => this.id('r')));
      cols.push(Array.from({ length: 2 + random(3) }, () => this.id('c')));
    });
    this.act(() => this.doc.getArray('order').insert(random(this.doc.getArray('order').length + 1), [id]));
  }

  /** One random edit. */
  step(random: Random): void {
    const order = this.doc.getArray<string>('order');
    const all = [...this.sheets().keys()].sort();
    const sheet = this.sheets().get(all[random(all.length)]) as Y.Map<unknown>;
    const axis = random(2) === 0 ? 'rows' : 'cols';
    const list = sheet.get(axis) as List;
    const flags = sheet.get(axis === 'rows' ? 'deletedRows' : 'deletedCols') as List;
    const ids = idsOf(list);
    const some = () => ids[random(ids.length)] ?? 'gone';
    const merges = sheet.get('merges') as Y.Map<string>;
    const style = ['st0', 'st1', 'st2', 'unknown'][random(4)];
    switch (random(26)) {
      case 0:
      case 1:
      case 2:
        return this.setEntry(sheet, 'cells', this.key(sheet, random), [1, 2, 'a', '=1', true, { f: '=2', to: this.key(sheet, random) }][random(6)], random(8) === 0, random);
      case 3:
        return this.setEntry(sheet, 'cells', this.key(sheet, random), undefined, false, random);
      case 4:
        return this.setEntry(sheet, 'cellStyles', this.key(sheet, random), random(3) === 0 ? undefined : style, random(8) === 0, random);
      case 5:
        return this.setEntry(sheet, axis === 'rows' ? 'rowProps' : 'colProps', some(), [undefined, { size: 30 }, { hidden: true }, { style }, {}][random(5)], random(8) === 0, random);
      case 6: {
        const batch = this.batch(list, random);
        // Repeats, also of ids that a batch inside this one holds.
        const added = Array.from({ length: 1 + random(3) }, () => (random(3) === 0 ? some() : this.id(axis[0])));
        const strings = added.filter((item) => item !== 'gone');
        return this.act(() => batch.insert(random(batch.length + 1), strings));
      }
      case 7: {
        const outer = this.batch(list, random);
        const inner = new Y.Array<unknown>();
        this.structure(() => outer.insert(random(outer.length + 1), [inner]));
        return this.act(() => inner.push([this.id(axis[0]), random(2) === 0 ? some() : this.id(axis[0])]));
      }
      case 22:
      case 23: {
        // An id that a batch inside another holds, written or taken away around that batch.
        const inner = listsOf(list).filter((batch) => batch.parent !== list && batch.toArray().some((item) => typeof item === 'string'));
        const batch = inner[random(inner.length)];
        if (!batch) return;
        const outer = batch.parent as List;
        const held = batch.toArray().filter((item) => typeof item === 'string');
        const id = held[random(held.length)];
        const copies = outer.toArray().flatMap((item, i) => (item === id ? [i] : []));
        return this.act(() => {
          if (copies.length > 0 && random(2) === 0) outer.delete(copies[random(copies.length)], 1);
          else outer.insert(random(outer.length + 1), [id]);
        });
      }
      case 8:
      case 9: {
        const batch = this.batch(flags, random);
        return this.act(() => batch.push([some()]));
      }
      case 24: {
        const outer = this.batch(flags, random);
        const inner = new Y.Array<unknown>();
        this.structure(() => outer.insert(random(outer.length + 1), [inner]));
        return this.act(() => inner.push([some()]));
      }
      case 25: {
        // Now and then only, so that the list keeps some.
        const drop = random(3) === 0 ? dropBatch(flags, random) : null;
        if (drop) this.act(drop);
        return;
      }
      case 10: {
        const held = listsOf(flags).filter((batch) => batch.length > 0);
        const batch = held[random(held.length)];
        return batch && this.act(() => batch.delete(random(batch.length), 1));
      }
      case 11: {
        const held = listsOf(list).filter((batch) => batch.toArray().some((item) => typeof item === 'string'));
        const batch = held[random(held.length)];
        if (!batch) return;
        const places = batch.toArray().flatMap((item, i) => (typeof item === 'string' ? [i] : []));
        return this.act(() => batch.delete(places[random(places.length)], 1));
      }
      case 12:
        return this.act(() => merges.set(this.key(sheet, random), this.key(sheet, random)));
      case 13: {
        const keys = [...merges.keys()].sort();
        return this.act(() => merges.delete(keys[random(keys.length)] ?? 'none'));
      }
      case 14: {
        const [key, value] = [['name', `N${random(9)}`], ['state', random(2) ? 'hidden' : 'visible'], ['color', '#102030'], ['frozenRows', random(3)], ['frozenCols', random(3)]][random(5)];
        return this.act(() => (random(4) === 0 ? sheet.delete(key as string) : sheet.set(key as string, value)));
      }
      case 15:
        return this.structure(() => this.doc.getMap('styles').set(style, random(2) ? { bold: true } : { italic: true }));
      case 16:
        return this.act(() => {
          const names = this.doc.getMap<string>('names');
          if (random(3) === 0) names.delete('n1');
          else names.set(random(2) ? 'n1' : `${all[random(all.length)]}/n2`, `=${random(5)}`);
          this.doc.getMap('settings').set('locale', random(2) ? 'en-US' : 'id-ID');
        });
      case 17: {
        if (order.length === 0 || random(3) === 0) return this.newSheet(random);
        const at = random(order.length);
        const id = order.get(at);
        return this.act(() => {
          order.delete(at, 1);
          if (random(3) > 0) order.insert(random(order.length + 1), random(4) === 0 ? [id, id] : [id]);
        });
      }
      case 18:
      case 19:
        this.undoManager.undo();
        return;
      case 20:
        this.undoManager.redo();
        return;
      default:
        return this.setEntry(sheet, 'cells', this.key(sheet, random), 'z', false, random);
    }
  }
}
