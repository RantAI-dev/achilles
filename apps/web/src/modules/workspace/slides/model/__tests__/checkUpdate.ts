// What one update may do, as `docs/slides.md` says it, checked against the document before it.
// The tables of keys are written out here on their own: taken from the model, they would agree with
// whatever the model writes.
import * as Y from 'yjs';
import * as rule from '../keyValues';
import { LINE_NAMES, SHAPE_NAMES } from '../shapes';
import { color, fill, fontSize, levels, line, link, MAX_ANGLE, MAX_LENGTH, PARAGRAPH_RULES } from '../styleValues';
import { alt, font, id, name, oneOf, only, position, whole } from '../values';

type Rule = (value: unknown) => boolean;
const by = (read: (value: unknown) => unknown): Rule => (value) => read(value) !== null;
const flag: Rule = (value) => value === true;
const among = <T extends string>(...words: T[]): Rule => by((value) => oneOf(value, words));
/** A key that holds a shared type, or is written only when its thing is made. */
type Key = Rule | { rule: Rule; fixed: true };
const fixed = (test: Rule): Key => ({ rule: test, fixed: true });

const isMap: Rule = (value) => value instanceof Y.Map;
const isBody: Rule = (value) => value instanceof Y.XmlFragment && !(value instanceof Y.XmlElement);
const vAlign = among('top', 'middle', 'bottom');
const pos = by(position);

const PAGE: Record<string, Key> = {
  type: fixed(among('slide', 'layout', 'master')), pos, parent: by(id), deleted: flag, name: by(name), bg: by(fill),
  colorMap: by(rule.colorMap), elements: fixed(isMap),
};
const PAGE_OF: Record<string, Record<string, Key>> = {
  slide: { hidden: flag, hideParent: flag, transition: by(rule.transition), notes: fixed(isBody) },
  layout: { hideParent: flag },
  master: { colors: by(rule.colorScheme), fonts: by(rule.fonts), titleStyle: by(levels), bodyStyle: by(levels), otherStyle: by(levels) },
};

const ELEMENT: Record<string, Key> = {
  kind: fixed(among('text', 'shape', 'line', 'image', 'table')), pos, deleted: flag, frame: by(rule.frame), group: by(id), name: by(name), alt: by(alt),
};
const ph = fixed(by(rule.placeholder));
const turned: Record<string, Key> = { rot: by((v) => whole(v, 0, MAX_ANGLE)), flip: among('h', 'v', 'hv'), stroke: by(line) };
const boxed: Record<string, Key> = { ph, link: by(link), fill: by(fill) };
const worded: Record<string, Key> = {
  inset: by(rule.inset), vAlign, fit: by(rule.fit), levels: by(levels), body: fixed(isBody),
};
const adjust = by(rule.adjust);
const shapeName: Rule = (value) => typeof value === 'string' && SHAPE_NAMES.has(value);
const ELEMENT_OF: Record<string, Record<string, Key>> = {
  text: { ...turned, ...boxed, ...worded },
  shape: { ...turned, ...boxed, ...worded, geom: shapeName, adjust },
  line: { ...turned, geom: (value) => typeof value === 'string' && LINE_NAMES.has(value), adjust, ends: by(rule.ends) },
  image: { ...turned, ph, link: by(link), geom: shapeName, adjust, image: by(id), crop: by(rule.crop), alpha: by((v) => whole(v, 0, 100_000)) },
  table: { ph, fill: by(fill), headerRow: flag, rows: fixed(isMap), cols: fixed(isMap), cells: fixed(isMap) },
};

const TRACK: Record<string, Key> = { pos, size: by((v) => whole(v, 1, MAX_LENGTH)), deleted: flag };
const CELL: Record<string, Key> = {
  body: fixed(isBody), fill: by(fill), vAlign, inset: by(rule.inset), spanTo: by(rule.spanTo),
  borderTop: by(line), borderRight: by(line), borderBottom: by(line), borderLeft: by(line),
};

const only1 = (key: string, read: (value: unknown) => unknown): Rule => (value) => {
  const map = only(value, [key]);
  return map !== null && read(map[key]) !== null;
};
const toggle: Rule = (value) => {
  const map = only(value, ['off']);
  return map !== null && (map.off === undefined || typeof map.off === 'boolean');
};
const MARKS: Record<string, Rule> = {
  bold: toggle, italic: toggle, underline: toggle, strike: toggle,
  link: by(link), color: only1('value', color), size: only1('value', fontSize), font: only1('value', font),
};
const ATTRIBUTES: Record<string, Rule> = {
  ...Object.fromEntries(Object.entries(PARAGRAPH_RULES).map(([key, read]) => [key, by(read)])),
  level: by((v) => whole(v, 0, 8)),
  start: by((v) => whole(v, 1, 32_767)),
};

/** What a document holds: the things that must stay as they are, and all that is wrong with it. */
interface Walk {
  /** Path of each thing and of each fixed key, with the id of the item that holds it. */
  kept: Map<string, string>;
  /** Path of each page, element, row, column and cell. */
  things: Set<string>;
  /** Path of each page, element, row and column, with whether it or what holds it is hidden. */
  hidden: Map<string, boolean>;
  wrong: Set<string>;
}

const itemOf = (map: Y.Map<unknown>, key: string): Y.Item => map._map.get(key)!;
const stamp = (item: Y.Item) => `${item.id.client}:${item.id.clock}`;
const nodeStamp = ({ _item }: { _item: Y.Item | null }) => (_item ? stamp(_item) : '?');

function walkBody(out: Walk, path: string, body: Y.XmlFragment): void {
  const paragraphs = body.toArray();
  if (paragraphs.length === 0) out.wrong.add(`${path}: no paragraph`);
  let units = 0;
  for (const node of paragraphs) {
    const at = `${path}/${nodeStamp(node as Y.XmlElement)}`;
    if (!(node instanceof Y.XmlElement) || node.nodeName !== 'paragraph') {
      out.wrong.add(`${at}: not a paragraph`);
      continue;
    }
    for (const [key, value] of Object.entries(node.getAttributes() as Record<string, unknown>)) {
      if (!Object.hasOwn(ATTRIBUTES, key)) out.wrong.add(`${at}/${key}: unknown attribute`);
      else if (value !== null && !ATTRIBUTES[key](value)) out.wrong.add(`${at}/${key}: bad value ${JSON.stringify(value)}`);
    }
    for (const child of node.toArray()) {
      // A break, a slide number and an empty text node count as one unit each.
      if (!(child instanceof Y.XmlText) || child.length === 0) units += 1;
      if (child instanceof Y.XmlText) {
        for (const { insert, attributes } of child.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[]) {
          if (typeof insert !== 'string') out.wrong.add(`${at}: not text`);
          else units += insert.length;
          for (const [key, value] of Object.entries(attributes ?? {})) {
            if (!Object.hasOwn(MARKS, key)) out.wrong.add(`${at}/${key}: unknown mark`);
            else if (!MARKS[key](value)) out.wrong.add(`${at}/${key}: bad value ${JSON.stringify(value)}`);
          }
        }
      } else if (!(child instanceof Y.XmlElement) || (child.nodeName !== 'hardBreak' && child.nodeName !== 'slideNumber')) {
        out.wrong.add(`${at}: unknown content`);
      } else if (child.length > 0 || Object.keys(child.getAttributes()).length > 0) {
        out.wrong.add(`${at}: ${child.nodeName} is not empty`);
      }
    }
  }
  if (paragraphs.length > 1000 || units > 32_767) out.wrong.add(`${path}: too long`);
}

/** The keys of one thing against its table. */
function walkKeys(out: Walk, path: string, map: Y.Map<unknown>, keys: Record<string, Key>, required: readonly string[]): void {
  for (const key of required) if (!map.has(key)) out.wrong.add(`${path}: missing ${key}`);
  for (const [key, value] of map.entries()) {
    const at = `${path}/${key}`;
    const item = itemOf(map, key);
    const known = Object.hasOwn(keys, key) ? keys[key] : null;
    if (!known) {
      out.wrong.add(`${at}: unknown key (${stamp(item)})`);
      continue;
    }
    const test = typeof known === 'function' ? known : known.rule;
    if (typeof known !== 'function') {
      out.kept.set(at, stamp(item));
      if (item.left !== null) out.wrong.add(`${at}: a fixed key written twice (${stamp(item)})`);
    }
    if (!test(value)) out.wrong.add(`${at}: bad value (${stamp(item)})`);
    else if (value instanceof Y.XmlFragment) walkBody(out, at, value);
  }
}

/** The entries of a Map of things. A key that held something before is a replaced shared type. */
function walkThings(out: Walk, path: string, value: unknown, each: (at: string, map: Y.Map<unknown>) => void): void {
  if (!(value instanceof Y.Map)) return;
  for (const [key, child] of value.entries()) {
    const at = `${path}/${key}`;
    const item = itemOf(value as Y.Map<unknown>, key);
    out.kept.set(at, stamp(item));
    out.things.add(at);
    if (item.left !== null) out.wrong.add(`${at}: a key used twice (${stamp(item)})`);
    if (id(key.split(':')[0]) === null) out.wrong.add(`${at}: bad id`);
    if (child instanceof Y.Map) each(at, child as Y.Map<unknown>);
    else out.wrong.add(`${at}: not a Map`);
  }
}

function walk(doc: Y.Doc): Walk {
  const out: Walk = { kept: new Map(), things: new Set(), hidden: new Map(), wrong: new Set() };
  for (const [root, type] of doc.share) {
    if (root !== 'settings' && root !== 'images' && root !== 'pages' && (type._start !== null || type._map.size > 0)) out.wrong.add(`root ${root}: unknown`);
  }
  walkKeys(out, 'settings', doc.getMap('settings'), { size: by(rule.slideSize) }, []);
  const images = doc.getMap('images');
  for (const [key, value] of images.entries()) {
    const item = itemOf(images, key);
    out.kept.set(`images/${key}`, stamp(item));
    if (id(key) === null || rule.imageEntry(value) === null) out.wrong.add(`images/${key}: bad entry (${stamp(item)})`);
  }

  const shown = (path: string, map: Y.Map<unknown>, under: boolean) => {
    const hidden = under || map.get('deleted') === true;
    out.hidden.set(path, hidden);
    return hidden;
  };
  walkThings(out, 'pages', doc.getMap('pages'), (at, page) => {
    const type = String(page.get('type'));
    const hidden = shown(at, page, false);
    const own = Object.hasOwn(PAGE_OF, type) ? PAGE_OF[type] : {};
    const required = ['type', 'pos', 'elements', ...(type === 'master' ? ['colors', 'fonts'] : ['parent']), ...(type === 'slide' ? ['notes'] : [])];
    walkKeys(out, at, page, { ...PAGE, ...own }, required);
    walkThings(out, `${at}/elements`, page.get('elements'), (path, element) => {
      const kind = String(element.get('kind'));
      const inner = shown(path, element, hidden);
      const needed = ['kind', 'pos'];
      if (!element.has('ph')) needed.push('frame', ...(kind === 'image' ? ['image'] : []));
      if (kind === 'shape') needed.push('geom');
      if (kind === 'text' || kind === 'shape') needed.push('body');
      if (kind === 'table') needed.push('rows', 'cols', 'cells');
      walkKeys(out, path, element, { ...ELEMENT, ...(Object.hasOwn(ELEMENT_OF, kind) ? ELEMENT_OF[kind] : {}) }, needed);
      for (const tracks of ['rows', 'cols']) {
        walkThings(out, `${path}/${tracks}`, element.get(tracks), (track, map) => {
          shown(track, map, inner);
          walkKeys(out, track, map, TRACK, ['pos', 'size']);
        });
      }
      walkThings(out, `${path}/cells`, element.get('cells'), (cell, map) => {
        const parts = cell.slice(cell.lastIndexOf('/') + 1).split(':');
        if (parts.length !== 3 || !parts.every((part) => id(part) !== null)) out.wrong.add(`${cell}: bad key`);
        walkKeys(out, cell, map, CELL, ['body']);
      });
    });
  });
  crowded(out);
  return out;
}

/** Live slides, elements, rows and columns, and stored rows, columns and cells past their limits. */
function crowded(out: Walk): void {
  const live = new Map<string, number>();
  const stored = new Map<string, number>();
  for (const path of out.things) {
    const parent = path.slice(0, path.lastIndexOf('/'));
    const most = parent.endsWith('/rows') || parent.endsWith('/cols') ? 300 : parent.endsWith('/cells') ? 10_000 : 0;
    if (most > 0) {
      stored.set(parent, (stored.get(parent) ?? 0) + 1);
      if (stored.get(parent)! > most) out.wrong.add(`${parent}: more than ${most} stored`);
    }
    const tracked = parent.endsWith('/elements') ? 500 : parent.endsWith('/rows') || parent.endsWith('/cols') ? 75 : 0;
    const held = parent === 'pages' ? (out.kept.has(`${path}/notes`) ? 500 : 0) : tracked;
    if (held === 0 || out.hidden.get(path) === true) continue;
    live.set(parent, (live.get(parent) ?? 0) + 1);
    if (live.get(parent)! > held) out.wrong.add(`${parent}: more than ${held}`);
  }
}

const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/'));

/** How many things of each counted kind the document stores, deleted ones too. */
function stored(doc: Y.Doc, { things }: Walk) {
  const held = { pages: 0, elements: 0, cells: 0, images: doc.getMap('images').size };
  for (const path of things) {
    const parent = parentOf(path);
    if (parent === 'pages') held.pages += 1;
    else if (parent.endsWith('/elements')) held.elements += 1;
    else if (parent.endsWith('/cells')) held.cells += 1;
  }
  return held;
}

const MOST = { pages: 2000, elements: 20_000, cells: 40_000, images: 2000, blocks: 300_000, bytes: 16 * 1024 * 1024 } as const;
const structs = (doc: Y.Doc) => [...doc.store.clients.values()].reduce((sum, list) => sum + list.length, 0);

/**
 * The limits of the whole document that the update takes it past, or further past. Size and blocks
 * are those of a document without what was deleted, as the server holds it; `after` keeps that, so
 * one is only built where it can pass a limit. `size` and `added` are those of `before` and the
 * update in bytes.
 */
function overfull(before: Y.Doc, after: Y.Doc, old: Walk, now: Walk, size: number, added: number): string[] {
  const [had, held] = [stored(before, old), stored(after, now)];
  const found: string[] = (['pages', 'elements', 'cells', 'images'] as const)
    .filter((key) => held[key] > MOST[key] && held[key] > had[key])
    .map((key) => `totals: more than ${MOST[key]} ${key}`);
  if (size + added <= MOST.bytes && structs(after) <= MOST.blocks) return found;
  const lean = new Y.Doc();
  Y.applyUpdate(lean, Y.encodeStateAsUpdate(after));
  const grown = Y.encodeStateAsUpdate(lean).length;
  if (grown > MOST.bytes && grown > size) found.push(`totals: more than ${MOST.bytes} bytes`);
  if (structs(lean) > MOST.blocks && structs(lean) > structs(before)) found.push(`totals: more than ${MOST.blocks} blocks`);
  return found;
}

/** What `update` does to `before` that the contract forbids; `[]` when nothing. */
export function checkUpdate(before: Y.Doc, update: Uint8Array): string[] {
  const after = new Y.Doc();
  // Kept, so that what the update deletes can still be told apart from what it never had.
  after.gc = false;
  const state = Y.encodeStateAsUpdate(before);
  Y.applyUpdate(after, state);
  Y.applyUpdate(after, update);
  if (after.store.pendingStructs !== null || after.store.pendingDs !== null) return ['the update does not apply'];
  const [old, now] = [walk(before), walk(after)];
  // A body that was there may be emptied, by two who each remove a paragraph; a new one starts with one (W3).
  const emptied = (line: string) => line.endsWith(': no paragraph') && old.kept.has(line.slice(0, -': no paragraph'.length));
  const found = [...now.wrong].filter((line) => !old.wrong.has(line) && !emptied(line));
  if (update.length > 512 * 1024) found.push('update: above 512 KiB');
  found.push(...overfull(before, after, old, now, state.length, update.length));
  for (const [path, item] of old.kept) {
    if (now.kept.get(path) !== item) found.push(`${path}: deleted, replaced or written again`);
  }
  for (const path of now.kept.keys()) {
    if (!old.kept.has(path) && old.things.has(parentOf(path))) found.push(`${path}: written after its thing was made`);
  }
  // The first content is made shown; all later structure is made hidden (rule W1).
  if (before.store.clients.size > 0) {
    for (const [path, hidden] of now.hidden) {
      if (!hidden && !old.hidden.has(path)) found.push(`${path}: shown in the update that made it`);
    }
  }
  return found;
}
