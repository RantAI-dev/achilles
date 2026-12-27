// The places of a sheet document and the structure in them (docs/sheets.md, "Schema").
import * as Y from 'yjs';
import { MAX_BATCH_LEVELS } from '../modules/workspace/sheets/model/limits';
import { isId } from '../modules/workspace/sheets/model/tokens';
import { isFilter } from './sheetFilter';
import {
  isCellEntry,
  isCellKey,
  isCellStyleEntry,
  isColor,
  isFrozen,
  isIdValue,
  isNameFormula,
  isNameKey,
  isPropsEntry,
  isSetting,
  isSheetName,
  isSheetState,
  isStyle,
  type ValueRule,
} from './sheetValues';

export type Type = Y.AbstractType<unknown>;

export interface Totals {
  cells: number;
  cellStyles: number;
  props: number;
  axisIds: number;
  deletedIds: number;
  merges: number;
}

export interface ListKind {
  /** What its items count towards. */
  total: keyof Totals;
  item: ValueRule;
  /** Rows or columns of a sheet, whose batches may hold batches. */
  axis?: 0 | 1;
}

export const LISTS: ReadonlyMap<string, ListKind> = new Map<string, ListKind>([
  ['rows', { total: 'axisIds', item: isIdValue, axis: 0 }],
  ['cols', { total: 'axisIds', item: isIdValue, axis: 1 }],
  ['deletedRows', { total: 'deletedIds', item: isIdValue }],
  ['deletedCols', { total: 'deletedIds', item: isIdValue }],
  ['rowProps', { total: 'props', item: isPropsEntry }],
  ['colProps', { total: 'props', item: isPropsEntry }],
  ['cells', { total: 'cells', item: isCellEntry }],
  ['cellStyles', { total: 'cellStyles', item: isCellStyleEntry }],
]);

/** The nine nested types of a sheet. */
export const NESTED = [...LISTS.keys(), 'merges'];

const SHEET_VALUES: ReadonlyMap<string, ValueRule> = new Map([
  ['name', isSheetName],
  ['state', isSheetState],
  ['color', isColor],
  ['frozenRows', isFrozen],
  ['frozenCols', isFrozen],
  ['filter', isFilter],
]);

/** A shared type the schema holds under `sheets`. Structure is never deleted. */
export type Node =
  | { at: 'sheet' }
  | { at: 'list'; kind: ListKind; sheet: Type }
  | { at: 'batch'; kind: ListKind; sheet: Type; level: number }
  | { at: 'merges' };

export type Place =
  /** A map entry that holds a value. */
  | { at: 'value'; rule: ValueRule }
  /** A place of the order or of a batch: values, and in an axis batches too. */
  | { at: 'items'; rule: ValueRule }
  /** A place that holds structure only. */
  | { at: 'types' };

const TYPES: Place = { at: 'types' };
const value = (rule: ValueRule): Place => ({ at: 'value', rule });

export const rootsOf = (doc: Y.Doc) => ({
  order: doc.getArray('order'),
  sheets: doc.getMap('sheets'),
  styles: doc.getMap('styles'),
  names: doc.getMap('names'),
  settings: doc.getMap('settings'),
});

export class Schema {
  /** A type keeps its place for as long as it lives. */
  private readonly nodes = new WeakMap<Type, Node | null>();

  constructor(readonly roots: ReturnType<typeof rootsOf>) {}

  /** What `type` is, or null when the schema has no such type where it sits. */
  nodeOf(type: Type): Node | null {
    let node = this.nodes.get(type);
    if (node === undefined) {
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
    if (parent === (this.roots.sheets as unknown)) return key !== null && type.constructor === Y.Map ? { at: 'sheet' } : null;
    const above = this.nodeOf(parent);
    if (above?.at === 'sheet' && key !== null) {
      if (key === 'merges') return type.constructor === Y.Map ? { at: 'merges' } : null;
      const kind = LISTS.get(key);
      return kind && type.constructor === Y.Array ? { at: 'list', kind, sheet: parent } : null;
    }
    if (key !== null || type.constructor !== Y.Array) return null;
    if (above?.at === 'list') return { at: 'batch', kind: above.kind, sheet: above.sheet, level: 0 };
    if (above?.at !== 'batch' || above.kind.axis === undefined || above.level >= MAX_BATCH_LEVELS) return null;
    return { ...above, level: above.level + 1 };
  }

  /** What may sit where `item` is, or null when nothing may. */
  placeOf(item: Y.Item): Place | null {
    const parent = item.parent as unknown;
    const key = item.parentSub;
    const { order, sheets, styles, names, settings } = this.roots;
    if (parent === order) return key === null ? { at: 'items', rule: isIdValue } : null;
    if (parent === sheets) return key !== null && isId(key) ? TYPES : null;
    if (parent === styles) return key !== null && isId(key) ? value(isStyle) : null;
    if (parent === names) return key !== null && isNameKey(key) ? value(isNameFormula) : null;
    if (parent === settings) return key === 'locale' || key === 'timeZone' ? value(isSetting) : null;
    const node = this.nodeOf(parent as Type);
    if (node?.at === 'sheet') {
      if (key === null) return null;
      const rule = SHEET_VALUES.get(key);
      if (rule) return value(rule);
      return NESTED.includes(key) ? TYPES : null;
    }
    if (node?.at === 'merges') return key !== null && isCellKey(key) ? value(isCellKey) : null;
    if (key !== null) return null;
    if (node?.at === 'list') return TYPES;
    return node?.at === 'batch' ? { at: 'items', rule: node.kind.item } : null;
  }
}
