/** What the menus offer to sort, as one group of `lineEntries`. */
import type { GridMenu } from '../grid/types';
import type { Controller } from './controller';
import type { LineEntry } from './lineEntries';
import { sortSheet } from './sorting';

export function sortEntries(c: Controller, target: GridMenu['target']): LineEntry[] {
  if (target !== 'col') return [];
  return [
    { label: 'Sort sheet A to Z', run: () => sortSheet(c, false) },
    { label: 'Sort sheet Z to A', run: () => sortSheet(c, true) },
  ];
}
