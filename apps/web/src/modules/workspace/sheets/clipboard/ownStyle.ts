import { field, must, number, record, text } from './ownValues';
import type { SheetStyle } from './types';

const COLOR = /^#[0-9A-Fa-f]{6}$/;
const FLAGS = ['bold', 'italic', 'underline', 'strike', 'wrap'] as const;
const SIDES = ['top', 'right', 'bottom', 'left'] as const;

function oneOf<const T extends string>(value: unknown, allowed: readonly T[]): T {
  const found = allowed.find((one) => one === value);
  must(found !== undefined);
  return found;
}

function named(value: unknown, max: number): string {
  const read = text(value, max);
  must(read !== '');
  return read;
}

function color(value: unknown): string {
  const read = text(value, 7);
  must(COLOR.test(read));
  return read;
}

function border(value: unknown): NonNullable<SheetStyle['border']> {
  const from = record(value);
  const read: NonNullable<SheetStyle['border']> = {};
  for (const side of SIDES) {
    if (!Object.hasOwn(from, side)) continue;
    const edge = record(from[side]);
    const style = oneOf(field(edge, 'style'), ['thin', 'medium', 'thick', 'double', 'dotted', 'dashed']);
    read[side] = Object.hasOwn(edge, 'color') ? { style, color: color(edge.color) } : { style };
  }
  return read;
}

/** A style in exactly the stored form of docs/sheets.md "Styles". Keys it does not name are left out. */
export function readStyle(value: unknown): SheetStyle {
  const from = record(value);
  const style: SheetStyle = {};
  const has = (key: string) => Object.hasOwn(from, key);
  if (has('numFmt')) style.numFmt = named(from.numFmt, 255);
  if (has('font')) style.font = named(from.font, 64);
  if (has('size')) {
    style.size = number(from.size);
    must(style.size >= 1 && style.size <= 409);
  }
  for (const flag of FLAGS) {
    if (!has(flag)) continue;
    must(from[flag] === true);
    style[flag] = true;
  }
  if (has('color')) style.color = color(from.color);
  if (has('fill')) style.fill = color(from.fill);
  if (has('align')) style.align = oneOf(from.align, ['left', 'center', 'right', 'justify']);
  if (has('vAlign')) style.vAlign = oneOf(from.vAlign, ['top', 'middle', 'bottom']);
  if (has('border')) style.border = border(from.border);
  return style;
}
