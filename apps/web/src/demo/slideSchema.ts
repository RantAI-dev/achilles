// Where things stand in a deck and which keys they have (docs/slides.md, crates/achilles-slides). The
// values are judged by the readers of the model.
import * as Y from 'yjs';
import * as value from '../modules/workspace/slides/model/keyValues';
import { ATTRIBUTE_RULES, BOX_RULES, CELL_RULES, MARK_RULES, type Rule, SLIDE_RULES, TRACK_RULES } from '../modules/workspace/slides/model/keys';
import type { Kind } from '../modules/workspace/slides/model/raw';
import { levels } from '../modules/workspace/slides/model/styleValues';
import { id, oneOf, position } from '../modules/workspace/slides/model/values';

export type Type = Y.AbstractType<unknown>;
export type PageType = 'slide' | 'layout' | 'master';

/** Whether a buffer or a BigInt is anywhere in a value, which the server refuses wherever it lands. */
export function hasBinary(held: unknown): boolean {
  if (typeof held === 'bigint' || held instanceof Uint8Array) return true;
  return held !== null && typeof held === 'object' && Object.values(held).some(hasBinary);
}

/** Plain data with nothing the server cannot store. A reader may skip a part that is `undefined`. */
export function plain(held: unknown): boolean {
  if (held === undefined || typeof held === 'bigint' || held instanceof Uint8Array) return false;
  if (held === null || typeof held !== 'object') return true;
  return Object.values(held).every(plain);
}

const takes = (rule: Rule) => (held: unknown): boolean => rule(held) !== null && plain(held);

export const ATTRIBUTE = (name: string, held: unknown): boolean =>
  Object.hasOwn(ATTRIBUTE_RULES, name) && (held === null || takes(ATTRIBUTE_RULES[name])(held));

/** A mark by its rule. `null` ends one. */
export const MARK = (name: string, held: unknown): boolean => Object.hasOwn(MARK_RULES, name) && (held === null || takes(MARK_RULES[name])(held));

export interface KeySpec {
  /** For a key that holds a value. */
  take?: (held: unknown) => boolean;
  /** For a key that holds a shared type. */
  nested?: 'map' | 'body';
  /** Written only when the thing is made, once, and never deleted. */
  fixed?: boolean;
  /** `framed`: only for an element without `ph`, which else takes it from its layout. */
  required?: boolean | 'framed';
}

type Keys = ReadonlyMap<string, KeySpec>;

const values = (rules: Readonly<Record<string, Rule>>): Record<string, KeySpec> =>
  Object.fromEntries(Object.entries(rules).map(([key, rule]) => [key, { take: takes(rule) }]));

const flag: KeySpec = { take: (held) => held === true };
const pos: KeySpec = { take: takes(position), required: true };
const word = (...words: string[]): KeySpec => ({ take: (held) => oneOf(held, words) !== null, fixed: true, required: true });
const map: KeySpec = { nested: 'map', fixed: true, required: true };
const body: KeySpec = { nested: 'body', fixed: true, required: true };
const required = (spec: KeySpec): KeySpec => ({ ...spec, required: true });

const slide = values(SLIDE_RULES);
const { parent, hidden, hideParent, name, bg, colorMap, transition } = slide;
const page = { type: word('slide', 'layout', 'master'), pos, deleted: flag, name, bg, colorMap, elements: map };
const style: KeySpec = { take: takes(levels) };

const PAGE_KEYS: Readonly<Record<PageType, Keys>> = {
  slide: new Map(Object.entries({ ...page, parent: required(parent), hidden, hideParent, transition, notes: body })),
  layout: new Map(Object.entries({ ...page, parent: required(parent), hideParent })),
  master: new Map(
    Object.entries({
      ...page,
      colors: required({ take: takes(value.colorScheme) }),
      fonts: required({ take: takes(value.fonts) }),
      titleStyle: style,
      bodyStyle: style,
      otherStyle: style,
    }),
  ),
};

function elementKeys(kind: Kind): Keys {
  const keys: Record<string, KeySpec> = { ...values(BOX_RULES[kind]), kind: word(kind), pos, deleted: flag };
  keys.frame = { ...keys.frame, required: 'framed' };
  if (keys.ph) keys.ph = { ...keys.ph, fixed: true };
  if (kind === 'image') keys.image = { ...keys.image, required: 'framed' };
  if (kind === 'shape') keys.geom = required(keys.geom);
  if (kind === 'text' || kind === 'shape') keys.body = body;
  if (kind === 'table') Object.assign(keys, { rows: map, cols: map, cells: map });
  return new Map(Object.entries(keys));
}

const ELEMENT_KEYS = new Map<unknown, Keys>((['text', 'shape', 'line', 'image', 'table'] as const).map((kind) => [kind, elementKeys(kind)]));

const TRACK_KEYS: Keys = new Map(Object.entries({ pos, size: required({ take: takes(TRACK_RULES.size) }), deleted: flag }));
const CELL_KEYS: Keys = new Map(Object.entries({ ...values(CELL_RULES), spanTo: { take: takes(value.spanTo) }, body }));

/** A shared type the schema holds. */
export type Node =
  | { at: 'page'; type: PageType; keys: Keys }
  | { at: 'element'; keys: Keys; placeholder: boolean; kind: unknown }
  | { at: 'track'; keys: Keys }
  | { at: 'cell'; keys: Keys }
  | { at: 'elements' | 'rows' | 'cols' | 'cells' }
  | { at: 'body' | 'paragraph' | 'text' | 'inline' };

export type Thing = Extract<Node, { keys: Keys }>;

export const isThing = (node: Node | null): node is Thing => node !== null && 'keys' in node;

/** Paragraphs, texts and inline elements are deleted as a person types; nothing else ever is. */
export const isRemovable = (node: Node | null): boolean => node?.at === 'paragraph' || node?.at === 'text' || node?.at === 'inline';

/** The keys a thing must have. */
export const requiredKeys = (node: Thing): string[] =>
  [...node.keys].filter(([, spec]) => spec.required === true || (spec.required === 'framed' && !(node.at === 'element' && node.placeholder))).map(([key]) => key);

/** Whether `key` may name a new thing in a map of this kind. */
export function thingKey(node: Node, key: string): boolean {
  if (node.at !== 'cells') return id(key) !== null;
  const parts = key.split(':');
  return parts.length === 3 && parts.every((part) => id(part) !== null);
}

/** The first value written under a key, which for a fixed one is the only one. */
const written = (type: Type, key: string): unknown => type._map.get(key)?.content.getContent()[0];

const has = (type: Type, key: string): boolean => type._map.has(key);

export const rootsOf = (doc: Y.Doc) => ({ settings: doc.getMap('settings'), images: doc.getMap('images'), pages: doc.getMap('pages') });

export class Schema {
  /** A type keeps its place for as long as it lives. */
  private readonly nodes = new WeakMap<Type, Node | null>();

  constructor(readonly roots: ReturnType<typeof rootsOf>) {}

  /** What `type` is, or null when the schema has no such type where it sits. */
  nodeOf(type: Type): Node | null {
    let node = this.nodes.get(type);
    if (node === undefined) {
      // Set first: a hand-made update can put types in each other in a ring.
      this.nodes.set(type, null);
      node = this.find(type);
      this.nodes.set(type, node);
    }
    return node;
  }

  private find(type: Type): Node | null {
    const item = type._item;
    if (!item) return null;
    const parent = item.parent as Type;
    const key = item.parentSub;
    const isMap = type.constructor === Y.Map;
    if (parent === (this.roots.pages as unknown)) {
      const found = isMap && key !== null ? oneOf(written(type, 'type'), ['slide', 'layout', 'master']) : null;
      return found && { at: 'page', type: found, keys: PAGE_KEYS[found] };
    }
    const above = this.nodeOf(parent);
    if (!above) return null;
    if (isThing(above)) {
      const spec = key === null ? undefined : above.keys.get(key);
      if (spec?.nested === 'body') return type.constructor === Y.XmlFragment ? { at: 'body' } : null;
      return spec?.nested === 'map' && isMap ? { at: key as 'elements' | 'rows' | 'cols' | 'cells' } : null;
    }
    if (above.at === 'body') return key === null && type instanceof Y.XmlElement && type.nodeName === 'paragraph' ? { at: 'paragraph' } : null;
    if (above.at === 'paragraph') {
      if (key !== null) return null;
      if (type.constructor === Y.XmlText) return { at: 'text' };
      const inline = type instanceof Y.XmlElement && (type.nodeName === 'hardBreak' || type.nodeName === 'slideNumber');
      return inline ? { at: 'inline' } : null;
    }
    if (above.at === 'text' || above.at === 'inline' || key === null || !isMap) return null;
    if (above.at === 'cells') return { at: 'cell', keys: CELL_KEYS };
    if (above.at !== 'elements') return { at: 'track', keys: TRACK_KEYS };
    const kind = written(type, 'kind');
    const keys = ELEMENT_KEYS.get(kind);
    return keys ? { at: 'element', keys, kind, placeholder: has(type, 'ph') } : null;
  }
}
