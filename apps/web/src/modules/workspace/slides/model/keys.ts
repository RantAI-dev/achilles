// The keys a copy keeps and a format may set, each with its rule. A rule gives `null` for a value
// that is not one.
import * as rule from './keyValues';
import { LINE_NAMES, SHAPE_NAMES } from './shapes';
import { color, fill, fontSize, levels, line, link, MAX_ANGLE, PARAGRAPH_RULES } from './styleValues';
import type { Kind } from './raw';
import { alt, font, id, name, oneOf, only, position, whole } from './values';

export type Rule = (value: unknown) => unknown;
export type Values = Record<string, unknown>;

/** The entries whose key has a rule and whose value keeps it. */
export function keep(entries: Iterable<[string, unknown]>, rules: Readonly<Record<string, Rule>>): Values {
  const out: Values = {};
  for (const [key, value] of entries) if (Object.hasOwn(rules, key) && rules[key](value) !== null) out[key] = value;
  return out;
}

const flag: Rule = (value) => (value === true ? true : null);
const geometry = (names: ReadonlySet<string>): Rule => (value) => (typeof value === 'string' && names.has(value) ? value : null);

/** A slide, without its position and what it holds. */
export const SLIDE_RULES: Readonly<Record<string, Rule>> = {
  parent: id, hidden: flag, hideParent: flag, name, bg: fill, colorMap: rule.colorMap, transition: rule.transition,
};

const COMMON = { frame: rule.frame, group: id, name, alt, ph: rule.placeholder };
const TURNED = { rot: (v: unknown) => whole(v, 0, MAX_ANGLE), flip: (v: unknown) => oneOf(v, ['h', 'v', 'hv']), stroke: line };
const WORDS = { fill, link, inset: rule.inset, vAlign: (v: unknown) => oneOf(v, ['top', 'middle', 'bottom']), fit: rule.fit, levels };
const SHAPED = { geom: geometry(SHAPE_NAMES), adjust: rule.adjust };

export const BOX_RULES: Readonly<Record<Kind, Readonly<Record<string, Rule>>>> = {
  text: { ...COMMON, ...TURNED, ...WORDS },
  shape: { ...COMMON, ...TURNED, ...WORDS, ...SHAPED },
  line: { frame: rule.frame, group: id, name, alt, ...TURNED, geom: geometry(LINE_NAMES), adjust: rule.adjust, ends: rule.ends },
  image: { ...COMMON, ...TURNED, ...SHAPED, link, image: id, crop: rule.crop, alpha: (v) => whole(v, 0, 100_000) },
  table: { ...COMMON, fill, headerRow: flag },
};

export const TRACK_RULES: Readonly<Record<string, Rule>> = {
  pos: position, size: (v) => whole(v, 1, 51_206_400),
};

/** A cell but for `spanTo`, whose rows and columns a copy has to rename. */
export const CELL_RULES: Readonly<Record<string, Rule>> = {
  fill, vAlign: WORDS.vAlign, inset: rule.inset, borderTop: line, borderRight: line, borderBottom: line, borderLeft: line,
};

export const ATTRIBUTE_RULES: Readonly<Record<string, Rule>> = {
  ...PARAGRAPH_RULES, level: (v) => whole(v, 0, 8), start: (v) => whole(v, 1, 32_767),
};

const toggle: Rule = (value) => {
  const map = only(value, ['off']);
  return map && (map.off === undefined || typeof map.off === 'boolean') ? map : null;
};
const holding = (read: Rule): Rule => (value) => {
  const map = only(value, ['value']);
  return map && read(map.value) !== null ? map : null;
};

export const MARK_RULES: Readonly<Record<string, Rule>> = {
  bold: toggle, italic: toggle, underline: toggle, strike: toggle,
  link, color: holding(color), size: holding(fontSize), font: holding(font),
};
