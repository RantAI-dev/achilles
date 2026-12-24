/** A table written into the three types of a browser's clipboard. */
import { OWN_TYPE, writeClipboard } from '../clipboard/clipboard';
import { MAX_INPUT } from '../clipboard/limits';
import type { ClipTable } from '../clipboard/types';

/**
 * Stands in our own HTML, so that a read of the clipboard that gives no type of ours, as a menu's does,
 * still knows the copy it came from.
 */
const MARK = 'data-achilles-copy';

export const markedCopy = (html: string): string | undefined => new RegExp(`${MARK}="([^"]{1,64})"`).exec(html)?.[1];

/** What our own type says beyond the shared format, which reads past it. */
export interface Extra {
  /** The ids of the first source cell, `rowId:colId`: they find it again after lines shifted. */
  corner: string;
  /** The formulas, by `row:col` of the table, whose value was not known at the copy. */
  unknown: string[];
  /** The id and the number each row of the table had, for a copy that left rows out between them. */
  kept?: [id: string, row: number][];
}

const CORNER = /^[A-Za-z0-9_-]{1,16}:[A-Za-z0-9_-]{1,16}$/;
const LINE = /^[A-Za-z0-9_-]{1,16}$/;

const isKept = (value: unknown): value is Extra['kept'] =>
  Array.isArray(value) &&
  value.every((one) => Array.isArray(one) && typeof one[0] === 'string' && LINE.test(one[0]) && Number.isInteger(one[1]) && one[1] > 0);
/** It is the last field, and no string of the JSON can hold it: their quotes are escaped. */
const EXTRA = ',"paste":';

export function readExtra(own: string): Extra | undefined {
  const at = own.lastIndexOf(EXTRA);
  if (at < 0) return undefined;
  try {
    const { corner, unknown, kept } = JSON.parse(own.slice(at + EXTRA.length, -1)) as Record<'corner' | 'unknown' | 'kept', unknown>;
    if (typeof corner !== 'string' || !CORNER.test(corner) || !Array.isArray(unknown)) return undefined;
    return { corner, unknown: unknown.filter((place) => typeof place === 'string'), kept: isKept(kept) ? kept : undefined };
  } catch {
    return undefined;
  }
}

/** Writes all of the table or nothing: false when one form is too large to be read back. */
export function putTable(data: DataTransfer, table: ClipTable, extra: Extra): boolean {
  const held = new Map<string, string>();
  writeClipboard({ setData: (type: string, value: string) => void held.set(type, value) } as DataTransfer, table);
  const own = held.get(OWN_TYPE);
  if (own) held.set(OWN_TYPE, `${own.slice(0, -1)}${EXTRA}${JSON.stringify(extra)}}`);
  const html = held.get('text/html') ?? '';
  const plain = held.get('text/plain') ?? '';
  // One empty cell is the only table whose plain text is empty.
  const lost = !html || (!plain && table.rows * table.cols > 1) || (held.get(OWN_TYPE)?.length ?? 0) > MAX_INPUT;
  if (lost) return false;
  const marked = html.replace('<table', `<table ${MARK}="${table.source!.copyId}"`);
  if (marked.length <= MAX_INPUT) held.set('text/html', marked);
  for (const [type, value] of held) data.setData(type, value);
  return true;
}
