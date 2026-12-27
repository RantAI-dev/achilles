/** What the tabs and their menu do to sheets. */
import type { Controller } from './controller';
import { copyName, newSheetName } from './sheetNames';

/** The colours a tab can be given: document data, so fixed values and not theme tokens. */
export const TAB_COLORS = [
  ['Red', '#D93025'],
  ['Orange', '#E8710A'],
  ['Yellow', '#F9AB00'],
  ['Green', '#188038'],
  ['Blue', '#1A73E8'],
  ['Purple', '#9334E6'],
  ['Grey', '#5F6368'],
] as const;

export function sheetCommands(c: Controller) {
  const model = () => c.workbook!.model;
  // A new name is taken neither as stored nor as shown.
  const names = () => [...model().raw.order.map((id) => model().raw.sheets.get(id)?.name ?? 'Sheet'), ...(c.text.shownNames?.().values() ?? [])];
  const place = (id: string) => model().raw.order.indexOf(id);
  const open = (sheet?: string) => sheet !== undefined && c.open(sheet);
  /** Before another sheet opens; an edit that cannot be written keeps this one. */
  const written = () => c.editing.commitAndMove('stay');
  return {
    add: () => written() && c.run(() => model().actions.addSheet(newSheetName(names())), 'tabs', open),
    duplicate: (id: string, name: string) => written() && c.run(() => model().actions.duplicateSheet(id, copyName(name, names())), 'tabs', open),
    rename: (id: string, name: string) => c.run(() => model().actions.renameSheet(id, name), 'tabs'),
    remove: (id: string) => c.run(() => model().actions.deleteSheet(id), 'tabs'),
    colour: (id: string, color: string | null) => c.run(() => model().actions.colorSheet(id, color), 'tabs'),
    hide: (id: string) => c.run(() => model().actions.setSheetState(id, 'hidden'), 'tabs'),
    show: (id: string) => written() && c.run(() => model().actions.setSheetState(id, 'visible'), 'tabs', () => c.open(id)),
    /** To where another sheet stands now. */
    moveTo: (id: string, other: string) => c.run(() => model().actions.moveSheet(id, place(other)), 'tabs'),
    hidden: () => {
      const shown = c.text.shownNames?.();
      return model()
        .raw.order.map((id) => [id, model().raw.sheets.get(id)] as const)
        .flatMap(([id, sheet]) => (sheet?.state === 'hidden' ? [{ id, name: shown?.get(id) ?? sheet.name ?? 'Sheet' }] : []));
    },
  };
}
