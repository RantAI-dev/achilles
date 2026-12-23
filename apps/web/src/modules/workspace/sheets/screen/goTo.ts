/** Goes where the name box says; the answer is why it cannot, or null. */
import { areaOf, selectRange } from '../grid/selection';
import { fits, parseReference } from './cellNames';
import type { Controller } from './controller';

export const NO_CELL = 'There is no such cell';

export function goTo(controller: Controller, text: string): string | null {
  const target = parseReference(text);
  if (!target) return NO_CELL;
  const { sheet, from, to } = target;
  const id = sheet === null ? controller.sheetId : controller.tabs.find((tab) => tab.name.toLowerCase() === sheet.toLowerCase())?.id;
  if (id === undefined) return 'There is no such sheet';
  if (!fits(areaOf(from, to), controller.view(id))) return NO_CELL;
  // An open edit is written first; one that cannot be keeps its reason on screen.
  if (!controller.editing.commitAndMove('stay')) return null;
  controller.open(id);
  controller.place(selectRange(controller.view().merges, from, to));
  controller.after = { reveal: true, focusGrid: true };
  return null;
}
