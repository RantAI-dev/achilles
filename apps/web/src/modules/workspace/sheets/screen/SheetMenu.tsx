import { MenuItem, MenuSeparator } from '../../../../components/ui/menu';
import { PointMenu, type MenuAt } from './PointMenu';
import { TAB_COLORS } from './sheetCommands';

export interface SheetMenuProps {
  at: MenuAt;
  onClose(): void;
  returnFocus(): HTMLElement | false;
  canMoveLeft: boolean;
  canMoveRight: boolean;
  onRename(): void;
  onDuplicate(): void;
  onDelete(): void;
  onMove(by: -1 | 1): void;
  onHide(): void;
  onColor(color: string | null): void;
}

export function SheetMenu(props: SheetMenuProps) {
  return (
    <PointMenu label="Sheet options" at={props.at} onClose={props.onClose} returnFocus={props.returnFocus}>
      <MenuItem onClick={props.onRename}>Rename</MenuItem>
      <MenuItem onClick={props.onDuplicate}>Duplicate</MenuItem>
      <MenuItem onClick={props.onDelete} destructive>
        Delete
      </MenuItem>
      <MenuSeparator />
      <MenuItem onClick={() => props.onMove(-1)} disabled={!props.canMoveLeft}>
        Move left
      </MenuItem>
      <MenuItem onClick={() => props.onMove(1)} disabled={!props.canMoveRight}>
        Move right
      </MenuItem>
      <MenuItem onClick={props.onHide}>Hide</MenuItem>
      <MenuSeparator />
      {TAB_COLORS.map(([name, color]) => (
        <MenuItem key={name} onClick={() => props.onColor(color)}>
          <span aria-hidden="true" className="h-3 w-3 rounded-full" style={{ backgroundColor: color }} />
          {name}
        </MenuItem>
      ))}
      <MenuItem onClick={() => props.onColor(null)}>No colour</MenuItem>
    </PointMenu>
  );
}
