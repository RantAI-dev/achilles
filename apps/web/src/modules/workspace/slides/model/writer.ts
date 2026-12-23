// How an action is written (rules W1 and W9): what it makes outside what undo takes back, what it
// shows and changes inside, in transactions that stay small, and all of it one step.
import type * as Y from 'yjs';
import type { History } from './history';

export interface Write {
  /** Undo takes it back. New structure is made without (W1). */
  tracked: boolean;
  /** A generous guess of what it adds to an update. */
  bytes: number;
  run: () => void;
}

/** What an action adds under each limit; a negative number gives room back. */
export interface Adds {
  slides?: number;
  pages?: number;
  elements?: number;
  cells?: number;
  images?: number;
  blocks?: number;
  bytes?: number;
  /** Elements not deleted, by page, of pages that are there already. */
  onPage?: ReadonlyMap<string, number>;
}

export interface Plan<T> {
  result: T;
  writes: Write[];
  adds?: Adds;
}

export const sizeOf = (data: unknown): number => 32 + 2 * new TextEncoder().encode(JSON.stringify(data) ?? '').length;

/** A change that undo takes back. */
export const change = (run: () => void, data: unknown = null): Write => ({ tracked: true, bytes: sizeOf(data), run });

const MAKE = { name: 'slides.make' };
/** Half of what one transaction may be, so that a short guess is still under it. */
const CHUNK = 256 * 1024;

export function apply(doc: Y.Doc, history: History, writes: readonly Write[]): number {
  return history.step(() => {
    for (let from = 0; from < writes.length; ) {
      const { tracked } = writes[from];
      let to = from + 1;
      let bytes = writes[from].bytes;
      while (to < writes.length && writes[to].tracked === tracked && bytes + writes[to].bytes <= CHUNK) bytes += writes[to++].bytes;
      const chunk = writes.slice(from, to);
      history.cut();
      doc.transact(() => chunk.forEach((write) => write.run()), tracked ? history.origin : MAKE);
      from = to;
    }
  });
}
