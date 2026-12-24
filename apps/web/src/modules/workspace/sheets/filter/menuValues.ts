/** The values a column's menu lists, and the list of a condition that the ticks on them make. */
import type { FilterCondition, SheetFilter } from '../model/filterTypes';
import { MAX_FILTER_TEXT_UTF16 } from '../model/limits';
import type { SheetView } from '../model/types';
import { columnValues } from '../screen/columnValues';
import type { Controller } from '../screen/controller';
import { sortOrder, type SortValue } from '../screen/sortOrder';
import { cellOf, filterSpan } from './filterRows';

export interface ColumnTexts {
  /** Of the rows that pass the other columns, in the order of a sort, blanks last. */
  listed: string[];
  /** Of every row of the filter. */
  all: ReadonlySet<string>;
}

/** A list holds a long text by as much of it as a cell's is compared by, never half a character. */
function compared(text: string): string {
  if (text.length <= MAX_FILTER_TEXT_UTF16) return text;
  const cut = text.slice(0, MAX_FILTER_TEXT_UTF16);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

export function columnTexts(c: Controller, view: SheetView, filter: SheetFilter, col: number): ColumnTexts | 'wait' | 'failed' {
  const span = filterSpan(view, filter);
  if (span.bottom < span.top) return { listed: [], all: new Set() };
  const others = [...filter.cols].filter(([other]) => other !== col);
  const area = { ...span, left: filter.area.left, right: filter.area.right };
  const columns = columnValues(c, view, area, [col, ...others.map(([other]) => other)], true);
  if (typeof columns === 'string') return columns;
  const passing = columns[0].map(() => true);
  for (const [at, [, condition]] of others.entries()) {
    const passes = c.text.filterCells(condition, columns[at + 1].map(cellOf));
    if (!passes) return 'wait';
    passes.forEach((passed, row) => (passing[row] &&= passed));
  }
  const all = new Set<string>();
  const listed = new Map<string, SortValue>();
  columns[0].forEach((value, row) => {
    const text = compared(value?.text ?? '');
    all.add(text);
    if (passing[row] && !listed.has(text)) listed.set(text, text === '' ? null : value!.value);
  });
  const texts = [...listed.keys()];
  const order = sortOrder([{ values: [...listed.values()], descending: false }], c.workbook!.model.raw.locale);
  return { listed: order.map((at) => texts[at]), all };
}

type Lists = Pick<FilterCondition, 'hide' | 'show'>;

/** Whether the lists of a condition let a text show. */
export function shownBy(condition: FilterCondition | undefined): (text: string) => boolean {
  const hide = new Set(condition?.hide);
  const show = condition?.show && new Set(condition.show);
  return (text) => !hide.has(text) && (!show || show.has(text));
}

export const listsOf = ({ hide, show }: FilterCondition = {}): Lists => ({ ...(hide && { hide }), ...(show && { show }) });

/**
 * The list to write for these ticks: the texts to hide or those to show, whichever are fewer. What
 * is not listed stays as it was.
 */
export function listsFor(before: FilterCondition | undefined, { listed, all }: ColumnTexts, ticked: (text: string) => boolean): Lists {
  const was = shownBy(before);
  if (listed.every((text) => ticked(text) === was(text))) return listsOf(before);
  const offered = new Set(listed);
  const hide: string[] = [];
  const show: string[] = [];
  for (const text of all) ((offered.has(text) ? ticked(text) : was(text)) ? show : hide).push(text);
  // Texts of the lists that no cell holds now.
  hide.push(...(before?.hide ?? []).filter((text) => !all.has(text)));
  if (hide.length === 0) return {};
  show.push(...(before?.show ?? []).filter((text) => !all.has(text)));
  return show.length < hide.length ? { show } : { hide };
}
