import React, { useState } from 'react';
import { Drawer } from 'vaul';
import { ChevronDown } from 'lucide-react';
import { usePhoneBack } from '../../lib/usePhoneBack';
import { ignoreTapsAbove } from '../../components/layout/phone/overSheets';
import { ContactsSidebarSection } from './ContactsSidebarSection';

/**
 * The phone's page header: the current list as a pill that opens every group in a bottom sheet,
 * with the page's actions beside it. The sidebar is behind ☰ on a phone, so the pill is the quick way
 * to switch lists without leaving the page.
 */
export const ContactsPhoneHeader: React.FC<{ title: string; count?: number; children?: React.ReactNode }> = ({ title, count, children }) => {
  const [open, setOpen] = useState(false);
  // Browser back (and Android's back gesture) closes the sheet instead of leaving Contacts.
  usePhoneBack(open, () => setOpen(false));
  return (
    <div className="flex h-14 shrink-0 items-center gap-2 px-4">
      <Drawer.Root open={open} onOpenChange={setOpen} direction="bottom" autoFocus>
        <Drawer.Trigger asChild>
          <button
            type="button"
            aria-label={`Show list: ${title}`}
            className="flex h-9 min-w-0 items-center gap-1.5 rounded-full bg-muted pl-3.5 pr-2.5 text-[15px] font-semibold text-foreground transition-[background-color,transform] duration-150 active:scale-[0.97] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <span className="truncate">{title}</span>
            {count !== undefined && <span className="shrink-0 text-[13px] font-normal tabular-nums text-fg-3 max-[380px]:hidden">{count.toLocaleString('en-US')}</span>}
            <ChevronDown aria-hidden="true" className="h-4 w-4 shrink-0 text-fg-3" />
          </button>
        </Drawer.Trigger>
        <Drawer.Portal>
          <Drawer.Overlay className="fixed inset-0 z-50 bg-black/40" />
          <Drawer.Content aria-modal="true" onPointerDownOutside={ignoreTapsAbove} className="fixed inset-x-0 bottom-0 z-50 flex max-h-[86dvh] flex-col rounded-t-[22px] bg-background pb-[max(env(safe-area-inset-bottom),16px)] outline-none">
            <Drawer.Handle className="mx-auto mt-2 mb-1 h-[5px] w-9 shrink-0 rounded-full bg-border" />
            <Drawer.Title className="px-5 pt-2 pb-2 text-[17px] font-semibold text-foreground">Show</Drawer.Title>
            <Drawer.Description className="sr-only">Pick which people to list</Drawer.Description>
            {/* Any pick inside the list closes the sheet; the list itself sets the new scope. */}
            <div
              className="overflow-y-auto px-3 pb-2 [&_nav_button]:h-11 [&_nav_button]:text-[15px] [&_nav_p]:text-[13px]"
              onClick={(e) => {
                if ((e.target as HTMLElement).closest('button')) setOpen(false);
              }}
            >
              <ContactsSidebarSection />
            </div>
          </Drawer.Content>
        </Drawer.Portal>
      </Drawer.Root>
      <div className="ml-auto flex shrink-0 items-center gap-1">{children}</div>
    </div>
  );
};
