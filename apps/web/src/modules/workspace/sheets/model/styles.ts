// The style table: what a style may hold, how a change merges into it, and ids made from content,
// so that two people who choose the same style write the same key.
import { MAX_FONT_LEN, MAX_FONT_SIZE, MAX_NUM_FMT_LEN, MIN_FONT_SIZE } from './limits';
import type { BorderEdge, BorderSide, SheetStyle, StyleChange } from './types';

const SIDES: BorderSide[] = ['top', 'right', 'bottom', 'left'];
const LINES = ['thin', 'medium', 'thick', 'double', 'dotted', 'dashed'];
const COLOR = /^#[0-9a-fA-F]{6}$/;
const ID_LENGTH = 11;
const LONGEST_ID = 16;

/** JSON with sorted keys, so that equal styles give equal text. */
export function canonical(value: unknown): string {
  if (typeof value !== 'object' || value === null) return JSON.stringify(value) ?? 'null';
  const entries = Object.entries(value)
    .filter(([, held]) => held !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([key, held]) => `${JSON.stringify(key)}:${canonical(held)}`).join(',')}}`;
}

const characters = (value: unknown, max: number): boolean =>
  typeof value === 'string' && value.length > 0 && [...value].length <= max;
const color = (value: unknown): boolean => typeof value === 'string' && COLOR.test(value);
const oneOf =
  (...allowed: string[]) =>
  (value: unknown): boolean =>
    allowed.includes(value as string);
const flag = (value: unknown): boolean => value === true;

const FIELDS: Record<Exclude<keyof SheetStyle, 'border'>, (value: unknown) => boolean> = {
  numFmt: (value) => characters(value, MAX_NUM_FMT_LEN),
  font: (value) => characters(value, MAX_FONT_LEN),
  size: (value) => typeof value === 'number' && value >= MIN_FONT_SIZE && value <= MAX_FONT_SIZE,
  bold: flag,
  italic: flag,
  underline: flag,
  strike: flag,
  wrap: flag,
  color,
  fill: color,
  align: oneOf('left', 'center', 'right', 'justify'),
  vAlign: oneOf('top', 'middle', 'bottom'),
};

function edgeAllowed(edge: unknown): boolean {
  if (typeof edge !== 'object' || edge === null) return false;
  const { style, color: ink, ...rest } = edge as Record<string, unknown>;
  return LINES.includes(style as string) && (ink === undefined || color(ink)) && Object.keys(rest).length === 0;
}

/** Whether the server would take every value this change sets. */
export function changeAllowed(change: StyleChange): boolean {
  return Object.entries(change).every(([key, value]) => {
    if (value === undefined || value === null) return true;
    if (key === 'border') {
      return Object.entries(value as object).every(
        ([side, edge]) => SIDES.includes(side as BorderSide) && (edge === null || edge === undefined || edgeAllowed(edge)),
      );
    }
    const allowed = FIELDS[key as keyof typeof FIELDS];
    // `false` turns a flag off.
    return allowed !== undefined && ((value === false && allowed === flag) || allowed(value));
  });
}

/** The style with the change merged in; `null` and `false` take a key away. */
export function mergeStyle(present: SheetStyle, change: StyleChange): SheetStyle {
  const next: Record<string, unknown> = { ...present };
  for (const [key, value] of Object.entries(change)) {
    if (value === undefined) continue;
    if (key === 'border') continue;
    if (value === null || value === false) delete next[key];
    else next[key] = value;
  }
  if (change.border === null) delete next.border;
  else if (change.border) {
    const border: Partial<Record<BorderSide, BorderEdge>> = { ...present.border };
    for (const side of SIDES) {
      const edge = change.border[side];
      if (edge === null) delete border[side];
      else if (edge) border[side] = edge.color === undefined ? { style: edge.style } : { style: edge.style, color: edge.color };
    }
    if (Object.keys(border).length > 0) next.border = border;
    else delete next.border;
  }
  return next as SheetStyle;
}

/** cyrb128, a small hash of good spread. It does not have to withstand an attacker. */
function hash(text: string): string {
  let a = 1779033703;
  let b = 3144134277;
  let c = 1013904242;
  let d = 2773480762;
  for (let i = 0; i < text.length; i += 1) {
    const k = text.charCodeAt(i);
    a = b ^ Math.imul(a ^ k, 597399067);
    b = c ^ Math.imul(b ^ k, 2869860233);
    c = d ^ Math.imul(c ^ k, 951274213);
    d = a ^ Math.imul(d ^ k, 2716044179);
  }
  a = Math.imul(c ^ (a >>> 18), 597399067);
  b = Math.imul(d ^ (b >>> 22), 2869860233);
  c = Math.imul(a ^ (c >>> 17), 951274213);
  d = Math.imul(b ^ (d >>> 19), 2716044179);
  const bytes = [a ^ b ^ c ^ d, b ^ a, c ^ a, d ^ a].flatMap((word) => [24, 16, 8, 0].map((shift) => (word >>> shift) & 255));
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/**
 * The id a style is stored under. While the id holds another style in `table`, it takes one more
 * character of the hash, so that every writer meets the same collision the same way.
 */
export function styleId(style: SheetStyle, table: (id: string) => SheetStyle | undefined): string {
  const text = canonical(style);
  for (let salt = ''; ; salt += '.') {
    const digest = hash(salt + text);
    for (let length = ID_LENGTH; length <= LONGEST_ID; length += 1) {
      const id = digest.slice(0, length);
      const held = table(id);
      if (held === undefined || canonical(held) === text) return id;
    }
  }
}
