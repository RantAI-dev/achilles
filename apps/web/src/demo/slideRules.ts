// The rules of a slide deck (docs/slides.md, crates/achilles-slides). As the server does, each block
// is judged as the update sent it, at the place where it lands, so an edit costs by its own size and
// not by the deck's.
//
// The counts behind the limits are read once, when the check opens, and then kept by difference.
//
// What the server checks and the demo leaves out:
// - the cost of an update (4413)
// - the 16 MiB of a whole document (1009); the socket's frame limit holds one update to 1 MiB
// - a plain map that names one key twice, which reads as one key here
// - a stored document is taken as it is, not checked again when it is opened
// The server estimates the Yjs blocks and recounts; the demo counts those its copy holds.
import * as Y from 'yjs';
import { slideSize, imageEntry } from '../modules/workspace/slides/model/keyValues';
import { SEED_CLIENT, seedUpdate } from '../modules/workspace/slides/model/seed';
import { id } from '../modules/workspace/slides/model/values';
import { createServerDoc, type DocumentCheck, type DocumentRules, type RulesContext } from './documentRules';
import { grewPast } from './sheetCounts';
import { Counts, type Touched } from './slideCounts';
import { ATTRIBUTE, isRemovable, isThing, type KeySpec, MARK, plain, requiredKeys, rootsOf, Schema, thingKey, type Type } from './slideSchema';

const MAX_BLOCKS = 300_000;

type Struct = Y.Item | Y.GC;
type Content = Y.Item['content'];
type Sent = ReturnType<typeof Y.decodeUpdate>;

interface Change {
  deleted: Y.Item[];
  before: Map<number, number>;
}

function changeOf(transaction: Y.Transaction): Change {
  const deleted: Y.Item[] = [];
  Y.iterateDeletedStructs(transaction, transaction.deleteSet, (struct) => {
    if (struct instanceof Y.Item) deleted.push(struct);
  });
  return { deleted, before: transaction.beforeState };
}

/** Whether the update's own deletes cover all of `from` to `to` of `client`. */
function deletedBy({ ds }: Sent, client: number, from: number, to: number): boolean {
  let next = from;
  for (const range of [...(ds.clients.get(client) ?? [])].sort((a, b) => a.clock - b.clock)) {
    if (range.clock <= next) next = Math.max(next, range.clock + range.len);
  }
  return next >= to;
}

/** Whether every block from `from` to `to` of `client` is deleted now. */
function allDeleted(doc: Y.Doc, client: number, from: number, to: number): boolean {
  for (let next = from; next < to; ) {
    const held: Struct = Y.getItem(doc.store, Y.createID(client, next));
    if (!held.deleted) return false;
    next = held.id.clock + held.length;
  }
  return true;
}

const isInline = (type: unknown) => type instanceof Y.XmlElement && (type.nodeName === 'hardBreak' || type.nodeName === 'slideNumber');

/** What a person may have typed into a paragraph that another had deleted: it lands nowhere. */
function collected(content: Content): boolean {
  if (content instanceof Y.ContentFormat) return MARK(content.key, content.value);
  if (content instanceof Y.ContentType) return content.type.constructor === Y.XmlText || isInline(content.type);
  return content instanceof Y.ContentDeleted || content instanceof Y.ContentString || content instanceof Y.ContentAny;
}

/** One new block: where it landed, what it held when sent, and how many clocks it took. */
interface Block {
  held: Struct;
  content: Content;
  sent: number;
  /** Whether all its new clocks are deleted, so that it leaves no value. */
  gone(): boolean;
}

/** What an update made, for the checks and counts that need it whole. */
interface Made {
  things: Set<Y.Map<unknown>>;
  new: Set<Y.Map<unknown>>;
  images: number;
  text: Set<Type>;
  gone: Type[];
}

class Judge {
  readonly made = { things: new Set(), new: new Set(), images: 0, text: new Set(), gone: [] } as Made satisfies Touched;
  /** The fixed keys written by this update. */
  private readonly given = new Set<string>();

  constructor(
    private readonly schema: Schema,
    private readonly context: RulesContext,
    private readonly before: Map<number, number>,
  ) {}

  /** A value or every one of several, which then must all be deleted by now. */
  private values(block: Block, content: Y.ContentAny, take: (held: unknown) => boolean): boolean {
    return (block.sent === 1 || block.gone()) && content.arr.every(take);
  }

  takes(block: Block): boolean {
    const { held, content } = block;
    // Also where nothing reads them.
    if (content instanceof Y.ContentAny && content.arr.some((item) => typeof item === 'bigint' || item instanceof Uint8Array)) return false;
    const parent = held instanceof Y.GC ? null : (held.parent as Type);
    if (!parent || parent._item?.deleted) return collected(content);
    const item = held as Y.Item;
    const key = item.parentSub;
    const { settings, images, pages } = this.schema.roots;
    if (parent === (settings as unknown)) {
      if (key !== 'size') return false;
      return content instanceof Y.ContentDeleted || (content instanceof Y.ContentAny && this.values(block, content, (size) => slideSize(size) !== null && plain(size)));
    }
    if (parent === (images as unknown)) return key !== null && this.image(item, key, content);
    if (parent === (pages as unknown)) return key !== null && id(key) !== null && this.thing(item, content);
    const node = this.schema.nodeOf(parent);
    if (!node) return false;
    if (isThing(node)) {
      const spec = key === null ? undefined : node.keys.get(key);
      return spec !== undefined && this.field(block, parent, key!, spec);
    }
    switch (node.at) {
      case 'elements':
      case 'rows':
      case 'cols':
      case 'cells':
        return key !== null && thingKey(node, key) && this.thing(item, content);
      case 'body':
        return key === null && (content instanceof Y.ContentDeleted || this.piece(item, content));
      case 'paragraph':
        if (key === null) return content instanceof Y.ContentDeleted || this.piece(item, content);
        this.made.text.add(parent);
        if (content instanceof Y.ContentDeleted) return ATTRIBUTE(key, null);
        return content instanceof Y.ContentAny && this.values(block, content, (value) => ATTRIBUTE(key, value));
      case 'text':
        if (key !== null) return false;
        this.made.text.add(parent);
        if (content instanceof Y.ContentFormat) return MARK(content.key, content.value);
        return content instanceof Y.ContentDeleted || content instanceof Y.ContentString;
      default:
        return false;
    }
  }

  /** A paragraph in a body, or a text or inline element in a paragraph. */
  private piece(item: Y.Item, content: Content): boolean {
    if (!(content instanceof Y.ContentType)) return false;
    const type = (item.content as Y.ContentType).type as Type;
    if (!isRemovable(this.schema.nodeOf(type))) return false;
    this.made.text.add(type);
    return true;
  }

  /** A new page, element, row, column or cell. Its key is used once: nothing is ever replaced. */
  private thing(item: Y.Item, content: Content): boolean {
    if (!(content instanceof Y.ContentType) || item.left !== null || item.right !== null) return false;
    const type = (item.content as Y.ContentType).type as Type;
    if (!isThing(this.schema.nodeOf(type))) return false;
    this.made.new.add(type as unknown as Y.Map<unknown>);
    this.made.things.add(type as unknown as Y.Map<unknown>);
    return true;
  }

  private image(item: Y.Item, key: string, content: Content): boolean {
    if (id(key) === null || item.left !== null || item.right !== null) return false;
    if (!(content instanceof Y.ContentAny) || content.arr.length !== 1) return false;
    const entry = imageEntry(content.arr[0]);
    if (!entry || !this.context.blobAllowed(entry[0].slice(entry[0].lastIndexOf('/') + 1))) return false;
    this.made.images += 1;
    return true;
  }

  private field(block: Block, parent: Type, key: string, spec: KeySpec): boolean {
    const { content } = block;
    const owner = parent._item!.id;
    const made = owner.clock >= (this.before.get(owner.client) ?? 0);
    this.made.things.add(parent as unknown as Y.Map<unknown>);
    if (spec.fixed) {
      const slot = `${owner.client}:${owner.clock}:${key}`;
      if (!made || block.sent !== 1 || this.given.has(slot)) return false;
      this.given.add(slot);
    }
    if (content instanceof Y.ContentDeleted) return !spec.fixed;
    if (content instanceof Y.ContentType) {
      return spec.nested !== undefined && this.schema.nodeOf((block.held as Y.Item & { content: Y.ContentType }).content.type as unknown as Type) !== null;
    }
    return content instanceof Y.ContentAny && spec.take !== undefined && this.values(block, content, spec.take);
  }
}

/** The new blocks of `sent`, each with where it landed. Null when one of them may not be. */
function judge(judged: Judge, doc: Y.Doc, sent: Sent, before: Map<number, number>, seeding: boolean): boolean {
  for (const struct of sent.structs) {
    if (struct instanceof Y.Skip) continue;
    const { client, clock } = struct.id;
    const end = clock + struct.length;
    const from = Math.max(clock, before.get(client) ?? 0);
    if (from >= end) continue;
    if (!seeding && client === SEED_CLIENT) return false;
    if (struct instanceof Y.GC) {
      // A collected block belongs only where its sender deleted it.
      if (!deletedBy(sent, client, from, end)) return false;
      continue;
    }
    const { content, length } = struct as Y.Item;
    const gone = () => allDeleted(doc, client, from, end);
    for (let next = from; next < end; ) {
      const held: Struct = Y.getItem(doc.store, Y.createID(client, next));
      if (!judged.takes({ held, content, sent: length, gone })) return false;
      next = held.id.clock + held.length;
    }
  }
  return true;
}

/** No delete holds what is never deleted, stored or made by this update. */
function keepsAll(schema: Schema, deleted: Y.Item[]): boolean {
  return deleted.every((item) => {
    const parent = item.parent as Type;
    // What goes with a deleted paragraph.
    if (parent._item?.deleted) return true;
    if (item.content instanceof Y.ContentType) return isRemovable(schema.nodeOf(item.content.type as unknown as Type));
    if (parent === (schema.roots.images as unknown)) return false;
    const node = schema.nodeOf(parent);
    return !(isThing(node) && node.keys.get(item.parentSub ?? '')?.fixed);
  });
}

/** Adds what the deletes touched: what is gone, the texts cut short and the things written to. */
function noteDeletes(schema: Schema, made: Made, deleted: Y.Item[]): void {
  for (const item of deleted) {
    const parent = item.parent as Type;
    if (item.content instanceof Y.ContentType) made.gone.push(item.content.type as unknown as Type);
    const node = schema.nodeOf(parent);
    if (node?.at === 'text') made.text.add(parent);
    if (isThing(node)) made.things.add(parent as unknown as Y.Map<unknown>);
  }
}

/** Every thing the update made or wrote to still has what it must have. */
function complete(schema: Schema, { things }: Made): boolean {
  return [...things].every((thing) => {
    const node = schema.nodeOf(thing as unknown as Type);
    return isThing(node) && requiredKeys(node).every((key) => thing.has(key));
  });
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, at) => byte === b[at]);

const blocksOf = (doc: Y.Doc) => [...doc.store.clients.values()].reduce((sum, structs) => sum + structs.length, 0);

function openSlideCheck(doc: Y.Doc, context: RulesContext, maxBlocks: number): DocumentCheck {
  // Without collection, a deleted item keeps what it held, which is judged as any other.
  const scratch = createServerDoc({ gc: false });
  const schema = new Schema(rootsOf(scratch));
  Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc));
  const seed = seedUpdate();
  const counts = new Counts(schema);
  let blocks = blocksOf(scratch);
  let change: Change | null = null;
  scratch.on('afterTransaction', (transaction: Y.Transaction) => {
    change = changeOf(transaction);
  });
  return {
    takes(update) {
      const empty = scratch.store.clients.size === 0;
      // An empty deck takes the seed as its first content, and nothing else.
      if (empty && !sameBytes(update, seed)) return false;
      const sent = Y.decodeUpdate(update);
      change = null;
      Y.applyUpdate(scratch, update, 'check');
      if (scratch.store.pendingStructs !== null || scratch.store.pendingDs !== null) return false;
      // The listener above has set it; an update that adds and deletes nothing leaves it empty.
      const changed = change as Change | null;
      if (!changed) return true;
      const judged = new Judge(schema, context, changed.before);
      if (!judge(judged, scratch, sent, changed.before, empty) || !keepsAll(schema, changed.deleted)) return false;
      noteDeletes(schema, judged.made, changed.deleted);
      if (!complete(schema, judged.made) || counts.take(judged.made)) return false;
      const before = blocks;
      blocks = blocksOf(scratch);
      return !grewPast(before, blocks, maxBlocks);
    },
    destroy: () => scratch.destroy(),
  };
}

/** `maxBlocks` is for the tests, which reach the block limit with a small deck. */
export const slideRulesWith = ({ maxBlocks }: { maxBlocks: number }): DocumentRules => ({
  open: (doc, context) => openSlideCheck(doc, context, maxBlocks),
});

export const slideRules: DocumentRules = slideRulesWith({ maxBlocks: MAX_BLOCKS });
