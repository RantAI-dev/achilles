/**
 * The menu of one column of the filter. It writes its own column alone, and closes with a word when
 * another person takes away what it is about.
 */
import { Popover as BasePopover } from '@base-ui/react/popover';
import { useLayoutEffect, useState } from 'react';
import { usePortalContainer } from '../../../../components/ui/portalContainer';
import { columnName } from '../grid/columnName';
import type { SheetFilter } from '../model/filterTypes';
import type { Controller } from '../screen/controller';
import { ColumnForm } from './ColumnForm';

/** A column by its id, so that it stays the same one when others insert beside it. */
export interface ColumnMenu {
  col: string;
  /** Where the button of its header cell is, in client coordinates. */
  at: DOMRect;
}

const REMOVED = 'The filter was removed';
const COLUMN_REMOVED = 'The column was removed';
const CHANGED = 'Someone else changed this column’s filter';

function whyGone(filter: SheetFilter | null, col: number | null, opened: string): string | null {
  if (!filter) return REMOVED;
  if (col === null || col < filter.area.left || col > filter.area.right) return COLUMN_REMOVED;
  return JSON.stringify(filter.cols.get(col) ?? null) === opened ? null : CHANGED;
}

export function FilterMenu({ controller, column, onClose }: { controller: Controller; column: ColumnMenu; onClose(): void }) {
  const container = usePortalContainer();
  const view = controller.view();
  const filter = view.filter();
  const col = view.colOf(column.col);
  const [opened] = useState(() => JSON.stringify((col !== null && filter?.cols.get(col)) || null));
  const gone = whyGone(filter, col, opened);

  const close = (toGrid = true) => {
    onClose();
    if (!toGrid) return;
    controller.after.focusGrid = true;
    controller.emit();
  };
  useLayoutEffect(() => {
    if (gone === null) return;
    close();
    controller.say(gone, 'cell');
  });
  if (gone !== null || !filter || col === null) return null;

  return (
    // A press elsewhere keeps the focus it brings.
    <BasePopover.Root open onOpenChange={(open, details) => !open && close(details.reason !== 'outside-press')}>
      <BasePopover.Portal container={container ?? undefined}>
        {/* Base UI itself, as PointMenu does: the shared popover takes no point to open at. */}
        <BasePopover.Positioner
          anchor={{ getBoundingClientRect: () => column.at }}
          side="bottom"
          align="start"
          sideOffset={4}
          collisionPadding={8}
          className="z-[60]"
        >
          <BasePopover.Popup
            aria-label={`Filter column ${columnName(col)}`}
            finalFocus={false}
            className="max-h-[var(--available-height)] overflow-y-auto rounded-lg border border-border bg-popover p-2 text-popover-foreground shadow-lg outline-none"
          >
            <ColumnForm controller={controller} filter={filter} col={col} close={close} />
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  );
}
