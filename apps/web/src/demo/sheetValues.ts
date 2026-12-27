// What one value of a sheet may be, by the place it is in (docs/sheets.md). The rules are those of
// the document model where it has them; names, settings and row and column props are only here.
import { validName } from '../modules/workspace/sheets/model/actions/sheets';
import { MAX_FROZEN, MAX_SIZE_PX } from '../modules/workspace/sheets/model/limits';
import { changeAllowed } from '../modules/workspace/sheets/model/styles';
import { isId } from '../modules/workspace/sheets/model/tokens';
import type { StoredCell, StyleChange } from '../modules/workspace/sheets/model/types';
import { cellRefusal, formulaRefusal } from '../modules/workspace/sheets/model/validate';

export type ValueRule = (value: unknown) => boolean;

const MAX_NAME_CHARS = 255;
const MAX_NAME_KEY_BYTES = 1_024;
const DEFINED_NAME = /^[\p{Alphabetic}_\\][\p{Alphabetic}0-9._]*$/u;
const SETTING = /^[A-Za-z0-9_+/-]{1,64}$/;
const utf8 = new TextEncoder();

/** A map of plain values. A decoded `__proto__` key would change the prototype, so that is none. */
export const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;

export const isIdValue: ValueRule = (value) => typeof value === 'string' && isId(value);
export const isSheetName: ValueRule = (value) => typeof value === 'string' && validName(value);
export const isSheetState: ValueRule = (value) => value === 'visible' || value === 'hidden';
export const isColor: ValueRule = (value) => typeof value === 'string' && changeAllowed({ color: value });
export const isFrozen: ValueRule = (value) => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_FROZEN;
export const isSetting: ValueRule = (value) => typeof value === 'string' && SETTING.test(value);
export const isNameFormula: ValueRule = (value) => typeof value === 'string' && formulaRefusal(value) === null;

/** A key of `names`: `name` or `sheetId/name`. */
export function isNameKey(key: string): boolean {
  if (utf8.encode(key).length > MAX_NAME_KEY_BYTES) return false;
  const slash = key.indexOf('/');
  if (slash >= 0 && !isId(key.slice(0, slash))) return false;
  const name = key.slice(slash + 1);
  return [...name].length <= MAX_NAME_CHARS && DEFINED_NAME.test(name);
}

export function isStyle(value: unknown): boolean {
  if (!isMap(value)) return false;
  // `changeAllowed` also takes what only a change may say: a value left out or turned off.
  const set = (held: unknown) => held !== undefined && held !== null && held !== false;
  // It looks a key up in a plain object, where the name of a built-in would be found.
  if (!Object.entries(value).every(([key, held]) => !(key in Object.prototype) && set(held))) return false;
  const { border } = value;
  const edges = (held: unknown) => isMap(held) && Object.values(held).every((edge) => isMap(edge) && Object.values(edge).every(set));
  if (border !== undefined && !edges(border)) return false;
  return changeAllowed(value as StyleChange);
}

/** The `row:col` key of a cell. */
export function isCellKey(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const [row, col, more] = value.split(':');
  return col !== undefined && more === undefined && isId(row) && isId(col);
}

function isCellContent(value: unknown): boolean {
  // An empty string is no content: a cleared cell has no entry.
  if (value === '') return false;
  if (typeof value !== 'number' && typeof value !== 'boolean' && typeof value !== 'string' && !isMap(value)) return false;
  return cellRefusal(value as StoredCell) === null;
}

function isProps(value: unknown): boolean {
  if (!isMap(value)) return false;
  return Object.entries(value).every(([key, held]) => {
    if (key === 'size') return typeof held === 'number' && held > 0 && held <= MAX_SIZE_PX;
    if (key === 'hidden') return held === true;
    return key === 'style' && isIdValue(held);
  });
}

/** An item of an entry list: a key and its value. */
const entry =
  (key: ValueRule, held: ValueRule): ValueRule =>
  (value) =>
    Array.isArray(value) && value.length === 2 && key(value[0]) && held(value[1]);

export const isPropsEntry = entry(isIdValue, isProps);
export const isCellEntry = entry(isCellKey, isCellContent);
export const isCellStyleEntry = entry(isCellKey, isIdValue);
