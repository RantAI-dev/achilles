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
  if (disabled || !content) {
    return children;
  }

  return (
    <BaseTooltip.Root>
      <BaseTooltip.Trigger render={children} />
      <BaseTooltip.Portal>
        <BaseTooltip.Positioner side={side} align={align} sideOffset={sideOffset} className="z-50">
          <BaseTooltip.Popup
            className={cn(
              'inline-flex items-center gap-1.5 rounded-md border border-border bg-popover px-2 py-1 text-xs font-medium text-popover-foreground shadow-md select-none pointer-events-none',
              'origin-[var(--transform-origin)] transition-[transform,opacity] duration-[125ms] ease-[cubic-bezier(0.23,1,0.32,1)]',
              'data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.97]',
              'data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.97]',
              'data-[instant]:duration-0',
              className
            )}
          >
            <span>{content}</span>
            {shortcut && (
              <kbd className="rounded border border-border/80 bg-muted/70 px-1 py-0.5 text-[10px] font-mono leading-none text-muted-foreground tabular-nums">
                {shortcut}
              </kbd>
            )}
          </BaseTooltip.Popup>
        </BaseTooltip.Positioner>
      </BaseTooltip.Portal>
    </BaseTooltip.Root>
  );
};
