import React from 'react';
import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import { X } from 'lucide-react';
import { cn } from '../../lib/cn';

export const Dialog = BaseDialog.Root;
export const DialogTrigger = BaseDialog.Trigger;
export const DialogClose = BaseDialog.Close;

export interface DialogContentProps {
  children: React.ReactNode;
  className?: string;
  title?: string;
  description?: string;
  showCloseButton?: boolean;
  alignTop?: boolean;
}

export const DialogContent: React.FC<DialogContentProps> = ({
  children,
  className,
  title,
  description,
  showCloseButton = true,
  alignTop = false,
}) => {
  return (
    <BaseDialog.Portal>
      <BaseDialog.Backdrop
        className={cn(
          'fixed inset-0 z-50 bg-black/45 backdrop-blur-[1.5px]',
          'transition-opacity duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]',
          'data-[starting-style]:opacity-0 data-[ending-style]:opacity-0'
        )}
      />
      <BaseDialog.Viewport
        className={cn(
          'fixed inset-0 z-50 flex justify-center px-4 overflow-y-auto',
          alignTop ? 'items-start pt-[10vh] pb-10' : 'items-center py-6'
        )}
      >
        <BaseDialog.Popup
          className={cn(
            'relative w-full max-w-lg rounded-lg border border-border bg-popover text-popover-foreground shadow-lg outline-none',
            'origin-center transition-[transform,opacity] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)]',
            'data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96]',
            'data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]',
            className
          )}
        >
          {(title || showCloseButton) && (
            <div className="flex items-start justify-between gap-3 px-5 py-3.5 border-b border-border">
              <div className="min-w-0">
                {title && (
                  <BaseDialog.Title className="text-base font-semibold tracking-tight text-foreground truncate">
                    {title}
                  </BaseDialog.Title>
                )}
                {description && (
                  <BaseDialog.Description className="mt-0.5 text-xs text-muted-foreground">
                    {description}
                  </BaseDialog.Description>
                )}
              </div>
              {showCloseButton && (
                <BaseDialog.Close
                  aria-label="Close"
                  className="h-8 w-8 shrink-0 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors duration-150 cursor-pointer active:scale-[0.97]"
                >
                  <X className="h-4 w-4" />
                </BaseDialog.Close>
              )}
            </div>
          )}
          {children}
        </BaseDialog.Popup>
      </BaseDialog.Viewport>
    </BaseDialog.Portal>
  );
};
