// Reports text a person typed that went with a block somebody else changed at the same moment. A
// split, a wrap or a move deletes the block and writes it anew, without what was typed into it since.
import * as Y from 'yjs';
import type { PmNode } from '../../../../lib/docCodec';
import { onReceivedBytes } from '../../../../lib/docSync/receivedBytes';
import { SERVER_ORIGIN, type DocClock } from '../../../../lib/docSync/types';
import { broughtBack, deletedText, movedChars, TypedChars, writtenText, type Char, type Deleted } from './typedText';

/** How long nothing may arrive before the loss is taken as real. */
const SETTLE_MS = 1000;
/** What a change names may never arrive. After this long, what was held is judged without it. */
const HOLD_MS = 10_000;

interface Lost {
  order: number;
  value: string;
  /** The deleted stretch it was part of, and where in it. */
  from: Deleted;
  at: number;
}

/** The text of each textblock of the shared document. */
function textblocks(node: Y.XmlFragment | Y.XmlElement, into: string[] = []): string[] {
  let text = '';
  for (const child of node.toArray()) {
    if (child instanceof Y.XmlElement) textblocks(child, into);
    else if (child instanceof Y.XmlText) {
      for (const part of child.toDelta() as { insert: unknown }[]) text += String(part.insert);
    }
  }
  if (text) into.push(text);
  return into;
}

/** How often `text` stands in the blocks. */
const count = (blocks: string[], text: string): number =>
  blocks.reduce((found, block) => found + block.split(text).length - 1, 0);

/**
 * The characters that were typed one after the other and stood side by side, as stretches. A letter
 * typed beside the same one can be recorded on either side of it, so only others like it may part two.
 */
function runsOf(lost: Lost[]): Lost[][] {
  const runs: Lost[][] = [];
  for (const one of lost.sort((a, b) => a.order - b.order)) {
    const last = runs.at(-1)?.at(-1);
    const follows =
      last && last.from === one.from && last.order + 1 === one.order && last.at < one.at &&
      one.from.chars.slice(last.at + 1, one.at).every((between) => between.value === one.value);
    if (follows) runs.at(-1)!.push(one);
    else runs.push([one]);
  }
  return runs;
}

const textOf = (run: { value: string }[]): string => run.map((one) => one.value).join('');

type Received = ReturnType<typeof Y.decodeUpdate>;

/**
 * The text that `transaction` wrote, each character once. What arrives inside a block deleted here is
 * dropped at once, so the received updates are read as well. What is still seen comes first.
 */
function writtenIn(doc: Y.Doc, transaction: Y.Transaction, updates: Received[]): Char[][] {
  const read = new Map<number, Set<number>>();
  const isNew = ({ client, clock }: Y.ID) => {
    if (clock < (transaction.beforeState.get(client) ?? 0)) return false;
    // One that waits for another is not in the document yet.
    if (clock >= (transaction.afterState.get(client) ?? 0)) return false;
    let clocks = read.get(client);
    if (!clocks) read.set(client, (clocks = new Set()));
    if (clocks.has(clock)) return false;
    clocks.add(clock);
    return true;
  };
  const written: Char[][] = [];
  for (const { structs } of updates) written.push(...writtenText(structs, isNew));
  for (const [client, end] of transaction.afterState) {
    const start = transaction.beforeState.get(client) ?? 0;
    const structs = doc.store.clients.get(client);
    if (end > start && structs) written.push(...writtenText(structs.slice(Y.findIndexSS(structs, start)), isNew));
  }
  const gone = ([{ client, clock }]: Char[]) => Number(Y.getItem(doc.store, Y.createID(client, clock)).deleted);
  return written.sort((a, b) => gone(a) - gone(b));
}

/** Watches what `doc` does from now on. The returned function stops it. */
export function watchLostText(doc: Y.Doc, clock: DocClock, report: (text: PmNode[]) => void): () => void {
  const typed = new TypedChars();
  // All this person ever typed here, also what they deleted since: an undo or redo may bring it back.
  // It holds ids in stretches, so it grows with what was typed in this editor and no further.
  const mine = new TypedChars();
  const remember = ({ client, clock }: Char, at: number) => {
    typed.add(client, clock, at);
    mine.add(client, clock, at);
  };
  // The version of a character that this person replaced themselves, by a move, an undo or a redo.
  const earlier = new Map<string, Y.ID>();
  const key = ({ client, clock }: Y.ID) => `${client}:${clock}`;
  /** Updates applied while some of what they name has not arrived. */
  let waiting: Received[] = [];
  // Yjs deletes at once and writes what it builds on later, so what was taken waits for its new place.
  let held: { deleted: Deleted[]; written: Char[][] } = { deleted: [], written: [] };
  let overdue: unknown = null;
  let received: Uint8Array[] = [];
  const unlisten = onReceivedBytes(doc, (update) => received.push(update));
  let order = 0;
  /** Stretches taken by remote changes that have not settled yet. */
  let pending: { order: number; text: string; without: number }[] = [];
  let timer: unknown = null;

  const settle = () => {
    timer = null;
    const blocks = textblocks(doc.getXmlFragment('default'));
    // Where it stands more often than without what was taken, it shows again.
    const shown = new Map<string, number>();
    const gone = pending.filter(({ text, without }) => {
      const spare = shown.get(text) ?? count(blocks, text) - without;
      shown.set(text, spare - 1);
      return spare <= 0;
    });
    pending = [];
    if (gone.length === 0) return;
    report(gone.map(({ text }) => ({ type: 'paragraph', content: [{ type: 'text', text }] })));
  };

  /** Notes what one transaction took, and how often each stretch would stand there without it. */
  const hold = (lost: Lost[], deleted: Deleted[], written: Char[][], moved: Map<Char, Char>) => {
    if (lost.length === 0) return;
    const blocks = textblocks(doc.getXmlFragment('default'));
    const alive = ({ client, clock }: Char) => !Y.getItem(doc.store, Y.createID(client, clock)).deleted;
    const taken = new Set(lost.map(({ from, at }) => from.chars[at]));
    // Of the rest only what was written anew would still stand there. What a change took and wrote
    // nowhere is gone for good, and the same words typed later show the lost ones again.
    const kept = deleted.map(({ chars }) =>
      textOf(chars.filter((char) => !taken.has(char) && moved.has(char) && alive(moved.get(char)!))),
    );
    const brought = written.map((stretch) => textOf(stretch.filter(alive)));
    for (const run of runsOf(lost)) {
      const text = textOf(run);
      const without = count(blocks, text) - count(brought, text) + count(kept, text);
      pending.push({ order: run[0].order, text, without });
    }
    pending.sort((a, b) => a.order - b.order);
  };

  const read = (transaction: Y.Transaction) => {
    const remote = transaction.origin === SERVER_ORIGIN;
    // What an update names counts until nothing waits: a part of it may be done only later.
    const updates = remote ? [...waiting, ...received.map((update) => Y.decodeUpdate(update))] : [];
    received = [];
    if (remote) waiting = doc.store.pendingStructs || doc.store.pendingDs ? updates : [];
    let written = writtenIn(doc, transaction, updates);

    const texts = new Set<Y.AbstractType<unknown>>();
    Y.iterateDeletedStructs(transaction, transaction.deleteSet, (struct) => {
      if (struct instanceof Y.Item && struct.content instanceof Y.ContentString) {
        texts.add(struct.parent as Y.AbstractType<unknown>);
      }
    });
    let deleted = [...texts].flatMap((text) => deletedText(text, transaction));
    if (remote) {
      deleted = [...held.deleted, ...deleted];
      written = [...held.written, ...written];
      held = { deleted, written };
      if (doc.store.pendingStructs !== null || doc.store.pendingDs !== null) {
        overdue ??= clock.setTimeout(() => judgeHeld(waiting), HOLD_MS);
        return;
      }
      return judgeHeld(updates);
    }
    judge(deleted, written, [], transaction);
  };

  const judgeHeld = (updates: Received[]) => {
    if (overdue !== null) clock.clearTimeout(overdue);
    overdue = null;
    const { deleted, written } = held;
    held = { deleted: [], written: [] };
    waiting = [];
    judge(deleted, written, updates, null);
  };

  /** Without `own`, the change came from the server. */
  const judge = (deleted: Deleted[], written: Char[][], updates: Received[], own: Y.Transaction | null) => {
    const remote = own === null;
    // A remote change names what its maker had; this person's own changes had everything.
    const had = ({ client, clock }: Pick<Char, 'client' | 'clock'>) =>
      !remote || updates.some(({ ds }) => Y.isDeleted(ds, Y.createID(client, clock)));
    const moved = movedChars(deleted, written, had);
    // Whoever deleted a version this person has since replaced had the text, and meant it.
    const meant = (char: Y.ID) => {
      for (let id: Y.ID | undefined = char; id; id = earlier.get(key(id))) if (had(id)) return true;
      return false;
    };

    const lost: Lost[] = [];
    for (const stretch of deleted) {
      for (const [index, char] of stretch.chars.entries()) {
        const at = typed.take(char.client, char.clock);
        if (at === undefined) continue;
        const copy = moved.get(char);
        if (copy) {
          remember(copy, at);
          if (!remote) earlier.set(key(copy), Y.createID(char.client, char.clock));
          const struct = Y.getItem(doc.store, Y.createID(copy.client, copy.clock));
          // Moved along, and alive: nothing is lost.
          if (!struct.deleted) continue;
          typed.take(copy.client, copy.clock);
          // Whoever moved it may have deleted it from its new place.
          if (meant(copy)) continue;
        } else if (meant(char)) {
          // Deleted by this person, or by one who had it and meant to.
          continue;
        }
        lost.push({ order: at, value: char.value, from: stretch, at: index });
      }
    }

    if (!remote) {
      const copies = new Set(moved.values());
      // An undo or redo types nothing: it brings back, and only what was this person's is remembered.
      const back = own.origin instanceof Y.UndoManager ? broughtBack(mine, doc.store, own) : null;
      for (const stretch of written) {
        for (const char of stretch) {
          if (copies.has(char)) continue;
          // A code block holds a line break as text where a paragraph holds a node: nobody typed it.
          if (char.value === '\n') continue;
          if (!back) {
            remember(char, order++);
            continue;
          }
          const old = back.get(`${char.client}:${char.clock}`);
          if (!old) continue;
          remember(char, old.order);
          earlier.set(`${char.client}:${char.clock}`, old.from);
        }
      }
      return;
    }
    hold(lost, deleted, written, moved);
    if (pending.length > 0) {
      if (timer !== null) clock.clearTimeout(timer);
      timer = clock.setTimeout(settle, SETTLE_MS);
    }
  };

  doc.on('afterTransaction', read);
  return () => {
    doc.off('afterTransaction', read);
    unlisten();
    if (timer !== null) clock.clearTimeout(timer);
    if (overdue !== null) clock.clearTimeout(overdue);
  };
}
