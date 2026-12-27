import React, { useRef } from 'react';
import {
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  ArrowUpToLine,
  MoreHorizontal,
} from 'lucide-react';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '../../components/ui/menu';
import { cn } from '../../lib/cn';
import type { ReorderAction } from './manualOrder';

export interface ReorderMenuProps {
  itemLabel: string;
  canMoveUp: boolean;
  canMoveDown: boolean;
  disabledReason?: string | null;
  onAction: (action: ReorderAction) => void;
  /** Keep the button hidden until row hover or focus-within on pointer devices (always shown on touch). */
  revealOnRowHover?: boolean;
  className?: string;
}

export const ReorderMenu: React.FC<ReorderMenuProps> = ({
  itemLabel,
  canMoveUp,
  canMoveDown,
  disabledReason,
  onAction,
  revealOnRowHover = false,
  className,
}) => {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const blocked = Boolean(disabledReason);

  const run = (action: ReorderAction) => {
    if (blocked) return;
    onAction(action);
    requestAnimationFrame(() => {
      triggerRef.current?.focus();
    });
  };

  return (
    <MenuRoot>
      <MenuTrigger
        ref={triggerRef}
        type="button"
        onClick={(event) => event.stopPropagation()}
        aria-label={`Order actions for ${itemLabel}`}
        title={disabledReason ?? `Reorder ${itemLabel}`}
        className={cn(
          'grid h-8 w-8 shrink-0 place-items-center rounded-md text-fg-3 transition-[opacity,background-color,color] duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer max-md:h-11 max-md:w-11',
          revealOnRowHover
            ? blocked
              ? 'opacity-0 group-hover/row:opacity-50 group-focus-within/row:opacity-50 focus-visible:opacity-50 data-[popup-open]:opacity-50 pointer-coarse:opacity-50'
              : 'opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 focus-visible:opacity-100 data-[popup-open]:opacity-100 pointer-coarse:opacity-100'
            : blocked && 'opacity-50',
          className,
        )}
      >
        <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
      </MenuTrigger>
      <MenuContent side="bottom" align="end" finalFocus={triggerRef} aria-label={`Reorder ${itemLabel}`}>
        {disabledReason && (
          <p className="px-2 py-1.5 text-xs text-muted-foreground">{disabledReason}</p>
        )}
        <MenuItem disabled={blocked || !canMoveUp} onClick={() => run('up')}>
          <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
          Move up
        </MenuItem>
        <MenuItem disabled={blocked || !canMoveDown} onClick={() => run('down')}>
          <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
          Move down
        </MenuItem>
        <MenuItem disabled={blocked || !canMoveUp} onClick={() => run('top')}>
          <ArrowUpToLine className="h-3.5 w-3.5" aria-hidden="true" />
          Move to top
        </MenuItem>
        <MenuItem disabled={blocked || !canMoveDown} onClick={() => run('bottom')}>
          <ArrowDownToLine className="h-3.5 w-3.5" aria-hidden="true" />
          Move to bottom
        </MenuItem>
      </MenuContent>
    </MenuRoot>
  );
};
