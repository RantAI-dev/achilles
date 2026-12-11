import React, { useRef } from 'react';
import { Drawer } from 'vaul';
import { focusMailSearch } from '../../../modules/mail/mailSearchState';
import type { BarItem } from '../railPrefs';
import { ignoreTapsAbove } from './overSheets';
import { barItemMeta, UnreadBadge, unreadLabel } from './PhoneBarPill';

/** The entries that do not fit on the phone bar, in a sheet behind its More button. */
export const PhoneMoreSheet: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: React.ReactElement;
  items: BarItem[];
  current: BarItem | null;
  searchLabel: string;
  getUnread: (id: BarItem) => number;
  onPick: (id: BarItem) => void;
}> = ({ open, onOpenChange, trigger, items, current, searchLabel, getUnread, onPick }) => {
  // A search puts focus in its own field, which the closing sheet would take back to More.
  const searching = useRef(false);
  const pick = (id: BarItem) => {
    searching.current = id === 'search';
    onOpenChange(false);
    onPick(id);
  };

  return (
    <Drawer.Root open={open} onOpenChange={onOpenChange} direction="bottom" autoFocus>
      <Drawer.Trigger asChild>{trigger}</Drawer.Trigger>
      <Drawer.Portal>
        <Drawer.Overlay className="fixed inset-0 z-50 bg-black/40" />
        <Drawer.Content
          onPointerDownOutside={ignoreTapsAbove}
          onCloseAutoFocus={(e) => {
            if (!searching.current) return;
            searching.current = false;
            e.preventDefault();
            focusMailSearch();
          }}
          className="fixed inset-x-0 bottom-0 z-50 flex max-h-[86dvh] flex-col rounded-t-[22px] bg-background pb-[max(env(safe-area-inset-bottom),16px)] outline-none"
        >
          <Drawer.Handle className="mx-auto mt-2 mb-1 h-[5px] w-9 shrink-0 rounded-full bg-border" />
          <Drawer.Title className="px-5 pt-2 pb-3 text-[17px] font-semibold text-foreground">More</Drawer.Title>
          <Drawer.Description className="sr-only">The apps that do not fit on your bar</Drawer.Description>
          <div className="grid grid-cols-4 gap-y-4 px-3 pb-2 overflow-y-auto">
            {items.map((id) => {
              const { label, Icon } = barItemMeta(id);
              const on = current === id;
              const unread = getUnread(id);
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => pick(id)}
                  aria-label={id === 'search' ? searchLabel : unreadLabel(label, unread)}
                  aria-current={on ? 'page' : undefined}
                  className="group flex flex-col items-center gap-1.5 rounded-xl py-1 outline-none cursor-pointer focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span
                    className={`relative h-14 w-14 grid place-items-center rounded-2xl transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] group-active:scale-[0.94] motion-reduce:transition-none ${
                      on ? 'bg-rail-on text-brand-text' : 'bg-muted text-foreground'
                    }`}
                  >
                    <Icon className="h-6 w-6" />
                    <UnreadBadge count={unread} />
                  </span>
                  <span aria-hidden="true" className={`text-[13px] leading-tight ${on ? 'font-medium text-foreground' : 'text-fg-2'}`}>
                    {label}
                  </span>
                </button>
              );
            })}
          </div>
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
};
