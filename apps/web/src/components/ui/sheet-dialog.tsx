import React, { useEffect, useRef, useState } from 'react';
import { Drawer } from 'vaul';
import { cn } from '../../lib/cn';
import { useIsPhone } from '../../lib/phone';
import { ignoreTapsAbove } from '../layout/phone/overSheets';
import { Dialog, DialogContent, type DialogContentProps } from './dialog';

interface SheetDialogContentProps {
  title: string;
  description: string;
  /** The desktop dialog's size and layout. */
  className?: string;
  /** The main action, which sits in the sheet's header on a phone; the dialog's footer carries it on a desktop. */
  action?: { label: string; disabled?: boolean } & ({ form: string } | { run: () => void });
  /** Where focus goes on close when the opener may be gone; a function's element wins on a phone too. */
  finalFocus?: DialogContentProps['finalFocus'];
  children: React.ReactNode;
}

const HEADER_BUTTON =
  'h-11 cursor-pointer rounded-lg px-2 text-base outline-none transition-opacity duration-150 active:opacity-60 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35';

/** How much of the page the on-screen keyboard covers: iOS lays it over the page and resizes only the visual viewport. */
function useKeyboardInset(): number {
  const [inset, setInset] = useState(0);
  useEffect(() => {
    const view = window.visualViewport;
    if (!view) return;
    // A pinch zoom shrinks the visual viewport too, with no keyboard in the way.
    const measure = () => setInset(view.scale > 1 ? 0 : Math.max(0, Math.round(window.innerHeight - view.height - view.offsetTop)));
    measure();
    view.addEventListener('resize', measure);
    view.addEventListener('scroll', measure);
    return () => {
      view.removeEventListener('resize', measure);
      view.removeEventListener('scroll', measure);
    };
  }, []);
  return inset;
}

/**
 * A dialog on a desktop, a tall sheet on a phone: Cancel, the title and the action stay above the
 * keyboard, and the sheet closes by dragging it down. Hide the desktop footer with `max-md:hidden`.
 */
export const SheetDialog: React.FC<{ open: boolean; onOpenChange: (open: boolean) => void; children: React.ReactNode }> = ({
  open,
  onOpenChange,
  children,
}) => {
  if (!useIsPhone()) return <Dialog open={open} onOpenChange={onOpenChange}>{children}</Dialog>;
  return (
    // The sheet already reaches the top, so vaul has no need to move it when the keyboard opens.
    <Drawer.Root open={open} onOpenChange={onOpenChange} direction="bottom" repositionInputs={false} autoFocus>
      {children}
    </Drawer.Root>
  );
};

export const SheetDialogContent: React.FC<SheetDialogContentProps> = ({ title, description, className, action, finalFocus, children }) => {
  if (!useIsPhone()) {
    return (
      <DialogContent title={title} description={description} className={className} finalFocus={finalFocus}>
        {children}
      </DialogContent>
    );
  }
  return <PhoneSheet title={title} description={description} action={action} finalFocus={finalFocus}>{children}</PhoneSheet>;
};

const PhoneSheet: React.FC<SheetDialogContentProps> = ({ title, description, action, finalFocus, children }) => {
  const keyboard = useKeyboardInset();
  const opener = useRef<Element | null>(null);
  return (
    <Drawer.Portal>
      <Drawer.Overlay className="fixed inset-0 z-50 bg-black/40" />
      <Drawer.Content
        onPointerDownOutside={ignoreTapsAbove}
        // These sheets open from state, with no trigger for the drawer to hand focus back to.
        onOpenAutoFocus={() => {
          opener.current = document.activeElement;
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          const chosen = typeof finalFocus === 'function' ? finalFocus('keyboard') : null;
          if (chosen instanceof HTMLElement) {
            chosen.focus({ preventScroll: true });
            return;
          }
          if (opener.current instanceof HTMLElement && opener.current.isConnected) opener.current.focus({ preventScroll: true });
        }}
        className="fixed inset-x-0 bottom-0 z-50 flex h-[92dvh] flex-col rounded-t-[26px] bg-background text-foreground outline-none dark:bg-popover"
      >
        <Drawer.Handle className="mx-auto mt-2 h-[5px] w-9 shrink-0 rounded-full bg-border" />
        <div className="grid shrink-0 grid-cols-[1fr_auto_1fr] items-center px-3 pb-1">
          <Drawer.Close className={cn(HEADER_BUTTON, 'justify-self-start text-muted-foreground')}>Cancel</Drawer.Close>
          <Drawer.Title className="truncate text-[17px] font-semibold">{title}</Drawer.Title>
          {action && (
            <button
              type={'form' in action ? 'submit' : 'button'}
              form={'form' in action ? action.form : undefined}
              onClick={'run' in action ? action.run : undefined}
              disabled={action.disabled}
              className={cn(HEADER_BUTTON, 'justify-self-end font-semibold tabular-nums')}
            >
              {action.label}
            </button>
          )}
        </div>
        <Drawer.Description className="sr-only">{description}</Drawer.Description>
        <div
          className="flex min-h-0 flex-1 flex-col overflow-hidden pb-[env(safe-area-inset-bottom)]"
          style={keyboard > 0 ? { paddingBottom: keyboard } : undefined}
        >
          {children}
        </div>
      </Drawer.Content>
    </Drawer.Portal>
  );
};
