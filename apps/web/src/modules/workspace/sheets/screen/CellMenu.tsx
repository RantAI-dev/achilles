/** The context menu of the grid. */
import { Fragment } from 'react';
import { MenuItem, MenuSeparator } from '../../../../components/ui/menu';
import type { GridAxisName, GridMenu } from '../grid/types';
import type { Controller } from './controller';
import { lineEntries } from './lineEntries';
import { PointMenu } from './PointMenu';

interface CellMenuProps {
  controller: Controller;
  menu: GridMenu;
  onClose(): void;
  onResize(axis: GridAxisName): void;
  returnFocus(): HTMLElement | false;
}

export function CellMenu({ controller, menu, onClose, onResize, returnFocus }: CellMenuProps) {
  const groups = lineEntries(controller, menu.target, onResize).filter((group) => group.length > 0);
  return (
    <PointMenu label="Cell options" at={menu} onClose={onClose} returnFocus={returnFocus}>
      {groups.map((group, index) => (
        <Fragment key={group[0].label}>
          {index > 0 && <MenuSeparator />}
          {group.map((entry) => (
            <MenuItem key={entry.label} onClick={entry.run}>
              {entry.label}
            </MenuItem>
          ))}
        </Fragment>
      ))}
    </PointMenu>
  );
}
