/** What the filter of the open sheet leaves, at the foot, and what can be done about it from there. */
import { Button } from '../../../../components/ui/button';
import type { Controller } from '../screen/controller';

export function FilterStatusLine({ controller, number }: { controller: Controller; number: (value: number) => string }) {
  const status = controller.filters?.status(controller.sheetId);
  if (!status || status.filter.cols.size === 0) return null;
  const { filter, shown, total, waiting, failed, stale } = status;

  // The button that was pressed goes away with what it changes.
  const again = () => {
    controller.after.focusGrid = true;
    controller.filters!.apply(controller.sheetId);
    controller.emit();
  };
  const clear = () => {
    const view = controller.view();
    const { model } = controller.workbook!;
    // The whole filter anew, so that the conditions of all columns go in one step to undo.
    const open = model.raw.sheets.get(view.id)!.filter?.bottom === undefined;
    controller.after.focusGrid = true;
    controller.run(() => model.actions.setFilter(view.id, filter.area, open), 'cell');
  };

  let words = `Filter: ${number(shown)} of ${number(total)} rows`;
  if (waiting) words = 'Filter: waiting for the formulas';
  else if (failed) words = 'Filter: the formulas could not be calculated, so every row shows';

  return (
    <span className="flex flex-wrap items-center gap-x-2 tabular-nums">
      <span role="status">
        {words}
        {stale && '. Rows changed since the filter was applied'}
      </span>
      {stale && (
        <Button variant="outline" size="sm" className="h-6" onClick={again}>
          Apply again
        </Button>
      )}
      {controller.canFilter && (
        <Button variant="ghost" size="sm" className="h-6" onClick={clear}>
          Clear filter
        </Button>
      )}
    </span>
  );
}
