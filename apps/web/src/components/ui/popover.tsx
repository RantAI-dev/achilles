import React from 'react';
import { Popover as BasePopover } from '@base-ui/react/popover';
import { cn } from '../../lib/cn';
import { usePortalContainer } from './portalContainer';

// A thin wrapper over Base UI Popover that portals to the PortalContainerContext element.

export const PopoverRoot = BasePopover.Root;
export const PopoverTrigger = BasePopover.Trigger;
export const PopoverClose = BasePopover.Close;

export interface PopoverContentProps {
  children: React.ReactNode;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  sideOffset?: number;
  className?: string;
  /** Where focus goes on close; Base UI's `finalFocus`. */
  finalFocus?: React.ComponentProps<typeof BasePopover.Popup>['finalFocus'];
  'aria-label'?: string;
  /** What the popup hangs on instead of its trigger, such as a row that stays put while the trigger moves. */
  anchor?: React.ComponentProps<typeof BasePopover.Positioner>['anchor'];
}

export const PopoverContent: React.FC<PopoverContentProps> = ({
  children,
  side = 'top',
  align = 'center',
  sideOffset = 8,
  className,
  finalFocus,
  'aria-label': ariaLabel,
  anchor,
}) => {
  const container = usePortalContainer();
  return (
    <BasePopover.Portal container={container ?? undefined}>
      <BasePopover.Positioner side={side} align={align} sideOffset={sideOffset} anchor={anchor} collisionPadding={8} className="z-[60]">
        <BasePopover.Popup
          aria-label={ariaLabel}
          finalFocus={finalFocus}
          className={cn(
            'rounded-lg border border-border bg-popover p-2 text-popover-foreground shadow-lg outline-none',
            'origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]',
            'data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96]',
            'data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96] motion-reduce:transition-none',
            className
          )}
        >
          {children}
        </BasePopover.Popup>
      </BasePopover.Positioner>
    </BasePopover.Portal>
  );
};
