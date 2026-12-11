import React, { useState } from 'react';
import { Drawer } from 'vaul';
import { useAccess } from '../../../api/AccessProvider';
import { setMailSearchOpen } from '../../../modules/mail/mailSearchState';
import { useAchilles } from '../../../store/AchillesContext';
import type { ModuleId } from '../../../types/achilles';
import { DEFAULT_RAIL_ORDER } from '../railItems';
import type { BarItem } from '../railPrefs';
import { useAppUnread } from '../useAppUnread';
import { useShellModules } from '../useShellModules';
import { barItemMeta, PhoneBarPill, UnreadBadge, unreadLabel } from './PhoneBarPill';
import { usePhoneBar } from './phoneBarPrefs';

/** The phone bar of the signed-in user; the tab bar and the Bottom bar page read the same one. */
export function useMyPhoneBar() {
  const { currentUser } = useAchilles();
  const { canAccess } = useAccess();
  const shellModules = useShellModules();
  return usePhoneBar(currentUser.id, DEFAULT_RAIL_ORDER.filter((id) => shellModules.includes(id)), canAccess('search'));
}

/**
 * The phone's bottom bar: the entries the user put on it, in their order (Home and Search
 * included, both movable and hideable), then More only when some shown entries do not fit; More
 * lists just those. Icons only; the name is for screen readers.
 */
export const PhoneTabBar: React.FC = () => {
  const { appMode, activeModule, setActiveModule, setAppMode, setHomeInConversation, setSearchOpen } = useAchilles();
  const bar = useMyPhoneBar();
  const getUnread = useAppUnread();
  const [moreOpen, setMoreOpen] = useState(false);

  const current = appMode === 'prototype' ? activeModule : null;
  const inMore = current !== null && bar.overflow.includes(current);
  const moreUnread = bar.overflow.some((id) => id !== 'search' && getUnread(id) > 0);
  const searchLabel = current === 'mail' ? 'Search mail' : 'Search';

  const pick = (id: BarItem) => {
    setMoreOpen(false);
    // In Mail, Search searches mail, as Gmail's does; elsewhere it opens the app-wide search.
    if (id === 'search') return current === 'mail' ? setMailSearchOpen(true) : setSearchOpen(true);
    setAppMode('prototype');
    setActiveModule(id);
    if (id === 'home') setHomeInConversation(false);
  };

  return (
    // A floating glass pill, as on iOS: the page scrolls on behind it, with no strip of its own.
    <nav
      aria-label="Primary navigation"
      className="pointer-events-none absolute inset-x-0 bottom-0 z-30 px-4 pb-[max(env(safe-area-inset-bottom),12px)] select-none"
    >
      <PhoneBarPill
        tabs={bar.tabs}
        current={inMore ? 'more' : (current as ModuleId | null)}
        getUnread={(id) => (id === 'search' ? 0 : getUnread(id))}
        onPick={pick}
        searchLabel={searchLabel}
        moreUnread={moreUnread}
        more={
          bar.overflow.length > 0
            ? (button) => (
                <Drawer.Root open={moreOpen} onOpenChange={setMoreOpen} direction="bottom">
                  <Drawer.Trigger asChild>{button}</Drawer.Trigger>
                  <Drawer.Portal>
          <Drawer.Overlay className="fixed inset-0 z-50 bg-black/40" />
          <Drawer.Content className="fixed inset-x-0 bottom-0 z-50 flex max-h-[86dvh] flex-col rounded-t-[22px] bg-background pb-[max(env(safe-area-inset-bottom),16px)] outline-none">
            <Drawer.Handle className="mx-auto mt-2 mb-1 h-[5px] w-9 shrink-0 rounded-full bg-border" />
            <Drawer.Title className="px-5 pt-2 pb-3 text-[17px] font-semibold text-foreground">More</Drawer.Title>
            <Drawer.Description className="sr-only">The apps that do not fit on your bar</Drawer.Description>
            <div className="grid grid-cols-4 gap-y-4 px-3 pb-2 overflow-y-auto">
              {bar.overflow.map((id) => {
                const { label, Icon } = barItemMeta(id);
                const on = current === id;
                const unread = id === 'search' ? 0 : getUnread(id);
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
              )
            : undefined
        }
      />
    </nav>
  );
};
