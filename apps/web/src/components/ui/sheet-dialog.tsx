import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { ChevronLeft } from 'lucide-react';
import { Drawer } from 'vaul';
import { cn } from '../../lib/cn';
import { useIsPhone } from '../../lib/phone';
import { usePhoneBack } from '../../lib/usePhoneBack';
import { ignoreTapsAbove } from '../../lib/ignoreTapsAbove';
import { Dialog, DialogContent, type DialogContentProps } from './dialog';

interface SheetDialogContentProps {
  title: string;
  description: string;
  /** The desktop dialog's size and layout. */
  className?: string;
  /** The main action, which sits in the sheet's header on a phone; the dialog's footer carries it on a desktop. */
  action?: { label: string; disabled?: boolean } & ({ form: string } | { run: () => void });
  /** Why the action failed. It sits outside the scrolling body, so it is seen from wherever the list is scrolled to. */
  error?: string | null;
  /** Where focus goes on close when the opener may be gone; a function's element wins on a phone too. */
  finalFocus?: DialogContentProps['finalFocus'];
  /** Replaces the phone header's Cancel with a Back that returns to the sheet this one came from. */
  backLabel?: string;
  /** The word for leaving a sheet that has nothing to cancel. */
  closeLabel?: string;
  children: React.ReactNode;
}

const FormError: React.FC<{ message?: string | null; className?: string }> = ({ message, className }) =>
  message ? (
    <p
      role="alert"
      className={cn('shrink-0 rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300', className)}
    >
      {message}
    </p>
  ) : null;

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
 * keyboard, and the sheet closes by dragging its handle down. Hide the desktop footer with `max-md:hidden`.
 */
// The root picks the mode and the content reads it: two separate media-query reads can disagree for one render
// while the window crosses the phone width, and a vaul sheet under a Base UI root throws and blanks the page.
const SheetMode = createContext<boolean | null>(null);

export const SheetDialog: React.FC<{ open: boolean; onOpenChange: (open: boolean) => void; children: React.ReactNode }> = ({
  open,
  onOpenChange,
  children,
}) => {
  const isPhone = useIsPhone();
  // These sheets look like pages, so Back closes the sheet and not the page behind it.
  usePhoneBack(isPhone && open, () => onOpenChange(false));
  if (!isPhone)
    return (
      <SheetMode.Provider value={false}>
        <Dialog open={open} onOpenChange={onOpenChange}>{children}</Dialog>
      </SheetMode.Provider>
    );
  // The sheet already reaches the top, so vaul has no need to move it when the keyboard opens. Only the
  // handle drags it shut: a drag that starts in the form would lose what was typed.
  return (
    <SheetMode.Provider value={true}>
      <Drawer.Root open={open} onOpenChange={onOpenChange} direction="bottom" repositionInputs={false} handleOnly autoFocus>
        {children}
      </Drawer.Root>
    </SheetMode.Provider>
  );
};

export const SheetDialogContent: React.FC<SheetDialogContentProps> = ({ title, description, className, action, error, finalFocus, backLabel, closeLabel, children }) => {
  const rootMode = useContext(SheetMode);
  const ownMode = useIsPhone();
  if (!(rootMode ?? ownMode)) {
    return (
      <DialogContent title={title} description={description} className={className} finalFocus={finalFocus}>
        <FormError message={error} className="mx-5 mt-5 -mb-2" />
        {children}
      </DialogContent>
    );
  }
  return <PhoneSheet title={title} description={description} action={action} error={error} finalFocus={finalFocus} backLabel={backLabel} closeLabel={closeLabel}>{children}</PhoneSheet>;
};

/** The open sheets, oldest first, each with the control focus returns to when it closes. */
interface OpenSheet {
  sheet: Element | null;
  opener: Element | null;
}
const openSheets: OpenSheet[] = [];

function dropSheet(entry: OpenSheet | null): void {
  const at = entry ? openSheets.indexOf(entry) : -1;
  if (at >= 0) openSheets.splice(at, 1);
}

const PhoneSheet: React.FC<SheetDialogContentProps> = ({ title, description, action, error, finalFocus, backLabel, closeLabel = 'Cancel', children }) => {
  const keyboard = useKeyboardInset();
  const opener = useRef<Element | null>(null);
  const content = useRef<HTMLDivElement>(null);
  const mine = useRef<OpenSheet | null>(null);
  // A sheet that unmounts without closing (its page went away) must not hand its opener on.
  useEffect(() => () => dropSheet(mine.current), []);
  return (
    <Drawer.Portal>
      <Drawer.Overlay className="fixed inset-0 z-50 bg-black/40" />
      <Drawer.Content
        onPointerDownOutside={ignoreTapsAbove}
        // These sheets open from state, with no trigger for the drawer to hand focus back to.
        ref={content}
        onOpenAutoFocus={() => {
          const active = document.activeElement;
          // New group from inside New chat: that sheet and its button go away, so this one takes its
          // opener. By now focus may already have left the closing sheet for the body.
          const host = active?.closest('[data-vaul-drawer]');
          const from = openSheets.find((s) => s.sheet === host) ?? (active === document.body || !active ? openSheets.at(-1) : undefined);
          opener.current = from ? from.opener : active;
          mine.current = { sheet: content.current, opener: opener.current };
          openSheets.push(mine.current);
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          dropSheet(mine.current);
          mine.current = null;
          // The sheet that replaced this one has focus and hands it back itself.
          if (openSheets.length > 0) return;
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
          {backLabel ? (
            <Drawer.Close className={cn(HEADER_BUTTON, 'inline-flex items-center justify-self-start pl-0.5 text-link')}>
              <ChevronLeft className="h-[22px] w-[22px]" />
              {backLabel}
            </Drawer.Close>
          ) : (
            <Drawer.Close className={cn(HEADER_BUTTON, 'justify-self-start text-muted-foreground')}>{closeLabel}</Drawer.Close>
          )}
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
        <FormError message={error} className="mx-4 mb-2" />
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
