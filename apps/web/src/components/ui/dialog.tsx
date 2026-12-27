import React from 'react';
import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import { X } from 'lucide-react';
import { cn } from '../../lib/cn';
import { usePortalContainer } from './portalContainer';

export const Dialog = BaseDialog.Root;
export const DialogTrigger = BaseDialog.Trigger;

export type DialogTitleProps = React.ComponentPropsWithoutRef<typeof BaseDialog.Title>;
export type DialogDescriptionProps = React.ComponentPropsWithoutRef<typeof BaseDialog.Description>;
export type DialogCloseProps = React.ComponentPropsWithoutRef<typeof BaseDialog.Close>;

/**
 * Accessible dialog title. Base UI links it to the popup via aria-labelledby.
 * Use it inside custom headers too, so screen readers get a name for the dialog.
 */
export function DialogTitle({ className, ...props }: DialogTitleProps) {
  return (
    <BaseDialog.Title
      className={cn('text-base font-semibold tracking-tight text-foreground', className)}
      {...props}
    />
  );
}

/**
 * Accessible dialog description. Base UI links it to the popup via aria-describedby.
 */
export function DialogDescription({ className, ...props }: DialogDescriptionProps) {
  return (
    <BaseDialog.Description
      className={cn('text-xs text-muted-foreground', className)}
      {...props}
    />
  );
}

/**
 * Icon close button for custom headers. Renders a type="button" with aria-label "Close dialog".
 */
export function DialogClose({ className, children, ...props }: DialogCloseProps) {
  return (
    <BaseDialog.Close
      aria-label="Close dialog"
      type="button"
      {...props}
      className={cn(
        'h-8 w-8 shrink-0 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]',
        className
      )}
    >
      {children ?? <X className="h-4 w-4" />}
    </BaseDialog.Close>
  );
}

export interface DialogContentProps {
  children: React.ReactNode;
  className?: string;
  title?: string;
  description?: string;
  showCloseButton?: boolean;
  alignTop?: boolean;
  instant?: boolean;
  /** Where focus goes on close when the opener may be gone; Base UI's `finalFocus`. */
  finalFocus?: React.ComponentProps<typeof BaseDialog.Popup>['finalFocus'];
  /** Where focus goes on open when the first control is not it; Base UI's `initialFocus`. */
  initialFocus?: React.ComponentProps<typeof BaseDialog.Popup>['initialFocus'];
}

export const DialogContent: React.FC<DialogContentProps> = ({
  children,
  className,
  title,
  description,
  showCloseButton = true,
  alignTop = false,
  instant = false,
  finalFocus,
  initialFocus,
}) => {
  // Inside a fullscreen element the browser draws only its subtree, so the dialog must portal
  // into the same container menus use; outside one this is `document.body`, as before.
  const container = usePortalContainer();
  return (
    <BaseDialog.Portal container={container ?? undefined}>
      <BaseDialog.Backdrop
        className={cn(
          'fixed inset-0 z-50 bg-black/45 backdrop-blur-[1.5px]',
          instant
            ? 'transition-none duration-0'
            : 'transition-opacity duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[ending-style]:opacity-0'
        )}
      />
      <BaseDialog.Viewport
        className={cn(
          'fixed inset-0 z-50 flex justify-center px-4 overflow-y-auto',
          alignTop ? 'items-start pt-[10vh] pb-10' : 'items-center py-6'
        )}
      >
        <BaseDialog.Popup
          finalFocus={finalFocus}
          initialFocus={initialFocus}
          className={cn(
            'relative w-full max-w-lg rounded-lg border border-border bg-popover text-popover-foreground shadow-lg outline-none origin-center',
            instant
              ? 'transition-none duration-0'
              : 'transition-[transform,opacity] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]',
            className
          )}
        >
          {(title || showCloseButton) && (
            <div className="flex items-start justify-between gap-3 px-5 py-3.5 border-b border-border shrink-0">
              <div className="min-w-0">
                {title && <DialogTitle className="truncate">{title}</DialogTitle>}
                {description && <DialogDescription className="mt-0.5">{description}</DialogDescription>}
              </div>
              {showCloseButton && <DialogClose />}
            </div>
          )}
          {children}
        </BaseDialog.Popup>
      </BaseDialog.Viewport>
    </BaseDialog.Portal>
  );
};
