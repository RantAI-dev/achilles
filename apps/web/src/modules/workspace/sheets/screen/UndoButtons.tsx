import { Redo2, Undo2 } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import type { Controller } from './controller';

export function UndoButtons({ controller }: { controller: Controller }) {
  const model = controller.workbook!.model;
  const editing = controller.editing.edit !== null;
  return (
    <div className="flex shrink-0">
      <Button variant="ghost" size="iconSm" aria-label="Undo" disabled={editing || !model.canUndo} onClick={controller.undo}>
        <Undo2 className="h-4 w-4" aria-hidden="true" />
      </Button>
      <Button variant="ghost" size="iconSm" aria-label="Redo" disabled={editing || !model.canRedo} onClick={controller.redo}>
        <Redo2 className="h-4 w-4" aria-hidden="true" />
      </Button>
    </div>
  );
}
