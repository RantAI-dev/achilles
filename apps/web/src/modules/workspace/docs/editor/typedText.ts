// Which characters this person wrote, by the client id and clock Yjs gives each, and reading the
// characters a transaction wrote or deleted.
import * as Y from 'yjs';

/** One character of the shared document. */
export interface Char {
  client: number;
  clock: number;
  value: string;
}

interface Range {
  clock: number;
  length: number;
  /** When the first one was typed; the others follow it. */
  order: number;
}

/**
 * The characters still held for this person. A stretch typed in one go is one range, so the memory
 * grows with the number of stretches, at most with what this person typed in this editor, and shrinks
 * as they delete.
 */
export class TypedChars {
  private readonly ranges = new Map<number, Range[]>();

  /** The index of the range that holds `clock`, or where one would go. */
  private find(list: Range[], clock: number): number {
    let low = 0;
    let high = list.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (list[middle].clock + list[middle].length <= clock) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  add(client: number, clock: number, order: number): void {
    let list = this.ranges.get(client);
    if (!list) this.ranges.set(client, (list = []));
    const at = this.find(list, clock);
    const before = list[at - 1];
    if (before && before.clock + before.length === clock && before.order + before.length === order) before.length += 1;
    else list.splice(at, 0, { clock, length: 1, order });
  }

  /** The parts of the held stretches that lie within `length` clocks of `client`, from `clock` on. */
  *within(client: number, clock: number, length: number): Generator<Range> {
    const list = this.ranges.get(client) ?? [];
    const end = clock + length;
    for (let at = this.find(list, clock); at < list.length && list[at].clock < end; at += 1) {
      const range = list[at];
      const from = Math.max(range.clock, clock);
      const to = Math.min(range.clock + range.length, end);
      yield { clock: from, length: to - from, order: range.order + from - range.clock };
    }
  }

  /** Forgets one character and says when it was typed; undefined for one not held. */
  take(client: number, clock: number): number | undefined {
    const list = this.ranges.get(client);
    if (!list) return undefined;
    const at = this.find(list, clock);
    const range = list[at];
    if (!range || clock < range.clock) return undefined;
    const offset = clock - range.clock;
    const rest = { clock: clock + 1, length: range.length - offset - 1, order: range.order + offset + 1 };
    const kept = [{ ...range, length: offset }, rest].filter((part) => part.length > 0);
    list.splice(at, 1, ...kept);
    return range.order + offset;
  }
}

/**
 * The stretches of text among `structs`, which are in the order of their clocks. Marks between the
 * characters do not end a stretch; a new block or text does.
 */
export function writtenText(structs: readonly (Y.Item | Y.GC | Y.Skip)[], isNew: (id: Y.ID) => boolean): Char[][] {
  const stretches: Char[][] = [];
  let open: Char[] = [];
  let next: Y.ID | null = null;
  const close = () => {
    if (open.length > 0) stretches.push(open);
    open = [];
  };
  for (const struct of structs) {
    const { client, clock } = struct.id;
    if (next && (next.client !== client || next.clock !== clock)) close();
    next = Y.createID(client, clock + struct.length);
    const content = struct instanceof Y.Item ? struct.content : null;
    if (content instanceof Y.ContentString) {
      for (let at = 0; at < content.str.length; at += 1) {
        const id = Y.createID(client, clock + at);
        if (isNew(id)) open.push({ client, clock: id.clock, value: content.str.charAt(at) });
      }
    } else if (!(content instanceof Y.ContentFormat)) close();
  }
  close();
  return stretches;
}

/** A stretch of characters that a transaction deleted, with the text around it as it was. */
export interface Deleted {
  chars: Char[];
  before: string;
  after: string;
}

/** The stretches of `text` that `transaction` deleted. */
export function deletedText(text: Y.AbstractType<unknown>, transaction: Y.Transaction): Deleted[] {
  const found: { from: number; to: number; chars: Char[] }[] = [];
  let was = '';
  let open: (typeof found)[number] | null = null;
  for (let item = text._start; item; item = item.right) {
    const { content, id } = item;
    if (!(content instanceof Y.ContentString)) continue;
    const existed = id.clock < (transaction.beforeState.get(id.client) ?? 0);
    const gone = existed && Y.isDeleted(transaction.deleteSet, id);
    if (!gone && item.deleted) continue;
    if (!gone) {
      open = null;
      if (existed) was += content.str;
      continue;
    }
    if (!open) found.push((open = { from: was.length, to: was.length, chars: [] }));
    for (let at = 0; at < content.str.length; at += 1) {
      open.chars.push({ client: id.client, clock: id.clock + at, value: content.str.charAt(at) });
    }
    was += content.str;
    open.to = was.length;
  }
  return found.map(({ from, to, chars }) => ({ chars, before: was.slice(0, from), after: was.slice(to) }));
}

/**
 * Where each character stands in `text`, if all of `text` is made of `chars` in their order, with every
 * one that `had` names among them and at least one more. Null otherwise.
 */
function aligned(chars: readonly Char[], text: string, had: (char: Char) => boolean): Map<Char, number> | null {
  const places = new Map<Char, number>();
  let from = 0;
  for (const char of chars.filter(had)) {
    const at = text.indexOf(char.value, from);
    if (at < 0) return null;
    places.set(char, at);
    from = at + 1;
  }
  const named = places.size;
  if (named === 0 || named === text.length) return null;
  const taken = new Set(places.values());
  let at = 0;
  for (const char of chars) {
    const known = places.get(char);
    if (known !== undefined) at = known + 1;
    else if (at < text.length && !taken.has(at) && text[at] === char.value) places.set(char, at++);
  }
  return places.size === text.length ? places : null;
}

/**
 * For each deleted character that was written again, its new id. A move deletes and writes anew, and
 * what it writes is what its maker had: `had` leaves out the characters that never reached them.
 */
export function movedChars(
  deleted: readonly Deleted[],
  written: readonly Char[][],
  had: (char: Char) => boolean,
): Map<Char, Char> {
  const moved = new Map<Char, Char>();
  const used = new Set<Char>();
  const pool = written.map((chars) => ({ chars, value: chars.map((one) => one.value).join('') }));

  /** Takes the first unused place that holds `value`. */
  const claim = (value: string): Char[] | null => {
    for (const stretch of pool) {
      for (let at = stretch.value.indexOf(value); at >= 0; at = stretch.value.indexOf(value, at + 1)) {
        const chars = stretch.chars.slice(at, at + value.length);
        if (chars.some((one) => used.has(one))) continue;
        for (const one of chars) used.add(one);
        return chars;
      }
    }
    return null;
  };

  const byLength = [...deleted].sort((a, b) => b.chars.length - a.chars.length);
  for (const stretch of byLength) {
    // A new text may hold more than its maker had of this one: the same words, typed here a second
    // time by an undo and a redo. They show in it, so they moved too.
    for (const written of pool) {
      const places = aligned(stretch.chars, written.value, had);
      if (!places || written.chars.some((one) => used.has(one))) continue;
      for (const [char, at] of places) {
        moved.set(char, written.chars[at]);
        used.add(written.chars[at]);
      }
      break;
    }
    const chars = stretch.chars.filter((char) => had(char) && !moved.has(char));
    const value = chars.map((one) => one.value).join('');
    for (let at = 0; at < value.length; ) {
      // The longest piece from here that was written again; shorter than three is a coincidence.
      let found: Char[] | null = null;
      let length = value.length - at;
      for (; !found && length >= Math.min(3, value.length - at); length -= 1) found = claim(value.slice(at, at + length));
      found?.forEach((one, index) => moved.set(chars[at + index], one));
      at += found?.length ?? 1;
    }
  }
  return moved;
}

/**
 * The characters of `mine` that an undo or redo of `transaction` brought back, under their new ids,
 * each with the order it was typed in and the version it replaces. Yjs links what it deleted to what
 * it wrote in its place. Only what the step names is looked at, however much was ever typed here.
 */
export function broughtBack(
  mine: TypedChars,
  store: Y.Doc['store'],
  transaction: Y.Transaction,
): Map<string, { order: number; from: Y.ID }> {
  const back = new Map<string, { order: number; from: Y.ID }>();
  // Set while the step's own transaction is being told.
  const step = (transaction.origin as Y.UndoManager).currStackItem;
  for (const [client, ranges] of step?.deletions.clients ?? []) {
    for (const range of ranges) {
      for (const { clock, length, order } of mine.within(client, range.clock, range.len)) {
        for (let at = 0; at < length; at += 1) {
          let id = Y.createID(client, clock + at);
          let item = Y.getItem(store, id);
          let from = id;
          while (item instanceof Y.Item && item.redone) {
            from = id;
            id = Y.createID(item.redone.client, item.redone.clock + id.clock - item.id.clock);
            item = Y.getItem(store, id);
          }
          if (id.clock < (transaction.beforeState.get(id.client) ?? 0)) continue;
          back.set(`${id.client}:${id.clock}`, { order: order + at, from });
        }
      }
    }
  }
  return back;
}
