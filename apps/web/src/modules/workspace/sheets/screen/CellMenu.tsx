/** The context menu of the grid. */
import { Fragment } from 'react';
import { MenuItem, MenuSeparator } from '../../../../components/ui/menu';
import type { GridAxisName, GridMenu } from '../grid/types';
import type { Controller } from './controller';
import { lineEntries } from './lineEntries';
import { PointMenu } from './PointMenu';
import type { SheetEditorProps } from './types';

interface CellMenuProps {
  controller: Controller;
  clipboard: SheetEditorProps['clipboard'];
  menu: GridMenu;
  onClose(): void;
  onResize(axis: GridAxisName): void;
  returnFocus(): HTMLElement | false;
}

interface Entry {
  label: string;
  keys?: string;
  run(): void;
}

export function CellMenu({ controller, clipboard, menu, onClose, onResize, returnFocus }: CellMenuProps) {
  const groups = [clipboard?.menu?.() ?? [], ...lineEntries(controller, menu.target, onResize)].filter(
    (group: Entry[]) => group.length > 0,
  ) as Entry[][];
  return (
    <PointMenu label="Cell options" at={menu} onClose={onClose} returnFocus={returnFocus}>
      {groups.map((group, index) => (
        <Fragment key={group[0].label}>
          {index > 0 && <MenuSeparator />}
          {group.map((entry) => (
            <MenuItem key={entry.label} onClick={entry.run}>
              {entry.label}
              {entry.keys && <span className="ml-auto pl-4 text-xs text-muted-foreground">{entry.keys}</span>}
            </MenuItem>
          ))}
        </Fragment>
      ))}
    </PointMenu>
  );
}
