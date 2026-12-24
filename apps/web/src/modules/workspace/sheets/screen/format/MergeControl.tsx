/** Merges the selection or takes the merge of the active cell apart. */
import { TableCellsMerge } from 'lucide-react';
import { Button } from '../../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../../components/ui/dialog';
import { ToolbarButton, ToolbarTip } from '../../../docs/ToolbarButton';
import { holdsHidden, SOME_HIDDEN } from '../../filter/hiddenSelection';
import { mergeAt } from '../../grid/selection';
import { heldCells } from '../cellCommands';
import type { Controller } from '../controller';
import { formatTarget, type Target } from './target';
import { useToolbarPopup } from './useToolbarPopup';

/** Says so, and true, when the filter hides rows of what would be merged. */
function refusedHidden(c: Controller): boolean {
  const { view, area } = formatTarget(c);
  if (!holdsHidden(c, view, area)) return false;
  c.say(SOME_HIDDEN, 'cell');
  return true;
}

function merge(c: Controller): void {
  // Asked again: the rows may have been hidden while the question was open.
  if (refusedHidden(c)) return;
  const { view, area } = formatTarget(c);
  c.run(() => c.workbook!.model.actions.merge(view.id, area), 'cell');
}

export function MergeControl({ controller, target }: { controller: Controller; target: Target }) {
  const question = useToolbarPopup(controller);
  const { view, anchor, area } = target;
  const merged = mergeAt(view.merges, anchor.row, anchor.col) !== undefined;
  const single = area.top === area.bottom && area.left === area.right;
  const press = () => {
    if (merged) controller.run(() => controller.workbook!.model.actions.unmerge(view.id, area), 'cell');
    else if (single || refusedHidden(controller)) return;
    // Counted on the press only, so that a render reads no cells of the selection.
    else if (heldCells(controller, view, area).some(([row, col]) => row !== area.top || col !== area.left)) question.onOpenChange(true);
    else merge(controller);
  };
  return (
    <>
      <ToolbarTip label={merged ? 'Unmerge cells' : 'Merge cells'}>
        <ToolbarButton label="Merge cells" icon={TableCellsMerge} aria-pressed={merged} aria-disabled={!merged && single} onClick={press} />
      </ToolbarTip>
      <Dialog open={question.open} onOpenChange={(open) => !open && question.close()} onOpenChangeComplete={question.onOpenChangeComplete}>
        <DialogContent
          title="Merge cells?"
          description="Only the first cell shows. What the others hold stays stored, and it will show again when the cells are unmerged."
          finalFocus={false}
          className="max-w-sm"
        >
          <div className="flex justify-end gap-2 px-5 py-3">
            <Button variant="outline" size="sm" onClick={question.close}>
              Cancel
            </Button>
            <Button
              size="sm"
              onClick={() => {
                merge(controller);
                question.close();
              }}
            >
              Merge
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
