/** The filter of a sheet in positions, docs/sheets.md "Filter". */
import type { Area } from './types';

export type FilterTest =
  | { is: 'empty' | 'notEmpty' }
  | { is: 'contains' | 'notContains' | 'startsWith' | 'endsWith' | 'textIs'; value: string }
  | { is: 'eq' | 'ne' | 'gt' | 'ge' | 'lt' | 'le'; value: number }
  | { is: 'between' | 'notBetween'; value: number; to: number }
  | { is: 'dateIs' | 'dateBefore' | 'dateAfter'; value: number };

/** `hide` or `show`, never both; a cell passes both the list and the test. */
export interface FilterCondition {
  hide?: readonly string[];
  show?: readonly string[];
  if?: FilterTest;
}

export interface SheetFilter {
  /** The header row is `area.top`. */
  readonly area: Area;
  /** By column number. */
  readonly cols: ReadonlyMap<number, FilterCondition>;
}

/** What a condition is compared with: the shown text and the number, if the value is one. */
export type FilterCell = readonly [text: string, number: number | null];
