import { Redo2, Undo2 } from 'lucide-react';
import { shortcutText } from '../../docs/toolbarActions';
import { ToolbarButton, ToolbarTip } from '../../docs/ToolbarButton';
import type { Controller } from './controller';

export function UndoButtons({ controller }: { controller: Controller }) {
  const model = controller.workbook!.model;
  const editing = controller.editing.edit !== null;
  return (
    <>
      <ToolbarTip label="Undo" shortcut={shortcutText('Mod+Z')}>
        <ToolbarButton label="Undo" icon={Undo2} aria-disabled={editing || !model.canUndo} onClick={controller.undo} />
      </ToolbarTip>
      <ToolbarTip label="Redo" shortcut={shortcutText('Mod+Shift+Z')}>
        <ToolbarButton label="Redo" icon={Redo2} aria-disabled={editing || !model.canRedo} onClick={controller.redo} />
      </ToolbarTip>
    </>
  );
}
