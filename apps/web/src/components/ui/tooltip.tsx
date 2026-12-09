import React from 'react';
import { Tooltip as BaseTooltip } from '@base-ui/react/tooltip';
import { cn } from '../../lib/cn';

export interface TooltipProviderProps {
  children: React.ReactNode;
  delay?: number;
  closeDelay?: number;
  timeout?: number;
}

export const TooltipProvider: React.FC<TooltipProviderProps> = ({
  children,
  delay = 350,
  closeDelay = 80,
  timeout = 400,
}) => {
  return (
    <BaseTooltip.Provider delay={delay} closeDelay={closeDelay} timeout={timeout}>
      {children}
    </BaseTooltip.Provider>
  );
};

export interface TooltipProps {
  content: React.ReactNode;
  children: React.ReactElement;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  sideOffset?: number;
  shortcut?: string;
  disabled?: boolean;
  className?: string;
}

export const Tooltip: React.FC<TooltipProps> = ({
  content,
  children,
  side = 'bottom',
  align = 'center',
  sideOffset = 6,
  shortcut,
  disabled = false,
  className,
}) => {
  if (!content) {
    return children;
  }

  // Disabling keeps the same tree: swapping in the bare child would remount it, and a menu that
  // uses this child as its anchor (profile, Apps) would then open at the top-left corner.
  return (
    <BaseTooltip.Root disabled={disabled}>
      <BaseTooltip.Trigger render={children} />
      <BaseTooltip.Portal>
        <BaseTooltip.Positioner side={side} align={align} sideOffset={sideOffset} className="z-50">
          <BaseTooltip.Popup
            className={cn(
              'inline-flex items-center gap-2 rounded-md bg-tip px-2 py-[5px] text-xs leading-4 font-medium text-tip-foreground select-none pointer-events-none',
              'origin-[var(--transform-origin)] transition-[transform,opacity] duration-[125ms] ease-[cubic-bezier(0.23,1,0.32,1)]',
              'data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.97]',
              'data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.97]',
              'data-[instant]:duration-0',
              className
            )}
          >
            <span>{content}</span>
            {shortcut && (
              <kbd className="rounded bg-[rgb(127_127_127/0.22)] px-1 py-0.5 text-[11px] leading-none opacity-85">
                {shortcut}
              </kbd>
            )}
          </BaseTooltip.Popup>
        </BaseTooltip.Positioner>
      </BaseTooltip.Portal>
    </BaseTooltip.Root>
  );
};
