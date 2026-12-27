import React from 'react';
import { Menu as BaseMenu } from '@base-ui/react/menu';
import { Check } from 'lucide-react';
import { cn } from '../../lib/cn';
import { usePortalContainer } from './portalContainer';

// A thin shadcn-style wrapper over Base UI Menu. The popup portals to the PortalContainerContext
// element (the fullscreen root when there is one), so it is never clipped by an overflow parent.

export const MenuRoot = BaseMenu.Root;
export const MenuTrigger = BaseMenu.Trigger;
export const MenuGroup = BaseMenu.Group;
export const MenuRadioGroup = BaseMenu.RadioGroup;

export interface MenuContentProps {
  children: React.ReactNode;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  sideOffset?: number;
  className?: string;
  /** Where focus goes on close; Base UI's `finalFocus`. */
  finalFocus?: React.ComponentProps<typeof BaseMenu.Popup>['finalFocus'];
  /** Accessible name for the menu, when the trigger's name does not fit. */
  'aria-label'?: string;
}

export const MenuContent: React.FC<MenuContentProps> = ({
  children,
  side = 'top',
  align = 'center',
  sideOffset = 8,
  className,
  finalFocus,
  'aria-label': ariaLabel,
}) => {
  const container = usePortalContainer();
  return (
    <BaseMenu.Portal container={container ?? undefined}>
      <BaseMenu.Positioner side={side} align={align} sideOffset={sideOffset} collisionPadding={8} className="z-[60]">
        <BaseMenu.Popup
          aria-label={ariaLabel}
          finalFocus={finalFocus}
          className={cn(
            'min-w-44 rounded-lg border border-border bg-popover p-1 text-sm text-popover-foreground shadow-lg outline-none',
            'origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]',
            'data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96]',
            'data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96] motion-reduce:transition-none',
            className
          )}
        >
          {children}
        </BaseMenu.Popup>
      </BaseMenu.Positioner>
    </BaseMenu.Portal>
  );
};

const itemClass =
  'flex w-full cursor-default select-none items-center gap-2 rounded-md px-2 py-1.5 outline-none data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground data-[disabled]:opacity-50';

export interface MenuItemProps {
  children: React.ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  /** Red text for a destructive action such as "End meeting for all". */
  destructive?: boolean;
  className?: string;
  'aria-label'?: string;
}

export const MenuItem: React.FC<MenuItemProps> = ({ children, onClick, disabled, destructive, className, ...rest }) => (
  <BaseMenu.Item
    onClick={onClick}
    disabled={disabled}
    aria-label={rest['aria-label']}
    className={cn(itemClass, destructive && 'text-destructive data-[highlighted]:text-destructive', className)}
  >
    {children}
  </BaseMenu.Item>
);

export interface MenuRadioItemProps {
  value: string;
  children: React.ReactNode;
  className?: string;
  /** Close the menu once the item is picked, for a menu that only switches one setting. */
  closeOnClick?: boolean;
}

export const MenuRadioItem: React.FC<MenuRadioItemProps> = ({ value, children, className, closeOnClick }) => (
  <BaseMenu.RadioItem value={value} closeOnClick={closeOnClick} className={cn(itemClass, 'pr-8 relative', className)}>
    {children}
    <BaseMenu.RadioItemIndicator className="absolute right-2 inline-flex items-center">
      <Check className="h-4 w-4" />
    </BaseMenu.RadioItemIndicator>
  </BaseMenu.RadioItem>
);

export const MenuLabel: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <BaseMenu.GroupLabel className="px-2 py-1 text-xs font-medium text-muted-foreground">{children}</BaseMenu.GroupLabel>
);

export const MenuSeparator: React.FC = () => <BaseMenu.Separator className="my-1 h-px bg-border" />;
