import React from 'react';
import { ChevronLeft } from 'lucide-react';
import { Drawer } from 'vaul';
import { usePhoneBack } from '../../../lib/usePhoneBack';
import { ignoreTapsAbove } from './overSheets';

/**
 * A full page that slides in from the right over the side drawer (You, Bottom bar). "‹ back", a
 * swipe right, Esc or browser back returns to whatever opened it, which is still open underneath.
 */
export const PhonePage: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the back button returns to, e.g. "Menu". */
  back: string;
  title: string;
  /** The page shows its title another way (the profile's name), so the heading is for screen readers only. */
  titleHidden?: boolean;
  description: string;
  /** The row that opened the page, which gets focus back. */
  openerRef: React.RefObject<HTMLElement | null>;
  children: React.ReactNode;
}> = ({ open, onOpenChange, back, title, titleHidden = false, description, openerRef, children }) => {
  usePhoneBack(open, () => onOpenChange(false));

  return (
    <Drawer.Root open={open} onOpenChange={onOpenChange} direction="right" autoFocus>
      <Drawer.Portal>
        {/* Radix hangs the scroll lock on the overlay: without one the sidebar's lock stays on top and eats every scroll here. */}
        <Drawer.Overlay className="fixed inset-0 z-50 bg-transparent" />
        <Drawer.Content
          onPointerDownOutside={ignoreTapsAbove}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            // A pick on the page may already have focus where it led, such as the search field.
            const active = document.activeElement;
            if (!active || active.contains(openerRef.current)) openerRef.current?.focus({ preventScroll: true });
          }}
          className="fixed inset-0 z-50 bg-sidebar outline-none"
        >
          {/* The scroll lives on an inner box: vaul gives the drawer touch-action none and a wide ::after,
              which on the drawer itself block touch scrolling and add a sideways scrollbar. */}
          <div className="h-full overflow-y-auto overflow-x-hidden overscroll-contain px-4 pt-[max(env(safe-area-inset-top),12px)] pb-[max(env(safe-area-inset-bottom),24px)]">
            <Drawer.Close className="-ml-2 flex h-11 items-center gap-0.5 rounded-lg pr-2 text-[15px] font-medium text-fg-2 outline-none transition-colors duration-150 active:text-foreground cursor-pointer focus-visible:ring-2 focus-visible:ring-ring">
              <ChevronLeft aria-hidden="true" className="h-5 w-5" />
              {back}
            </Drawer.Close>
            <Drawer.Title className={titleHidden ? 'sr-only' : 'mt-1 mb-4 text-[24px] font-semibold tracking-tight text-foreground'}>
              {title}
            </Drawer.Title>
            <Drawer.Description className="sr-only">{description}</Drawer.Description>
            {children}
          </div>
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
};
