/** What the menus offer to sort, as one group of `lineEntries`. */
import { belowHeader } from '../filter/hiddenSelection';
import type { GridMenu } from '../grid/types';
import type { Controller } from './controller';
import type { LineEntry } from './lineEntries';
import { openSortDialog } from './sortDialogState';
import { sortSheet } from './sorting';

export function sortEntries(c: Controller, target: GridMenu['target']): LineEntry[] {
  if (target === 'corner') return [];
  const { area, whole } = c.selection();
  const entries: LineEntry[] = [];
  if (target === 'col') {
    entries.push({ label: 'Sort sheet A to Z', run: () => sortSheet(c, false) });
    entries.push({ label: 'Sort sheet Z to A', run: () => sortSheet(c, true) });
  }
  // Whole columns span every row of the sheet, of which only the used ones are sorted.
  const bottom = whole === 'cols' || whole === 'all' ? (c.view().usedArea()?.bottom ?? area.top) : area.bottom;
  if (bottom > belowHeader(c.view(), area.top)) entries.push({ label: 'Sort range', run: () => openSortDialog(c) });
  return entries;
}
