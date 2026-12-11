import React, { useEffect, useRef, useState } from 'react';
import { LayoutGrid, Search } from 'lucide-react';
import { Drawer } from 'vaul';
import { useAccess } from '../../../api/AccessProvider';
import { useReserveCallWindowBottom } from '../../../modules/calls/state/callWindowInset';
import { openMailSearch, useMailSearchOpen } from '../../../modules/mail/mailSearchState';
import { useAchilles } from '../../../store/AchillesContext';
import type { ModuleId } from '../../../types/achilles';
import { DEFAULT_RAIL_ORDER, RAIL_ITEMS } from '../railItems';
import { useRailPrefs } from '../railPrefs';
import { useAppUnread } from '../useAppUnread';
import { useShellModules } from '../useShellModules';

const numberFormat = new Intl.NumberFormat('en-US');
/** Tabs before More: Home plus the user's first apps in rail order. */
const TAB_COUNT = 4;

const Badge: React.FC<{ count: number; ring: string }> = ({ count, ring }) =>
  count > 0 ? (
    <span
      aria-hidden="true"
      className={`absolute -top-1 left-[calc(50%+4px)] h-[18px] min-w-[18px] px-[5px] grid place-items-center rounded-full bg-badge text-badge-foreground text-[11px] font-semibold leading-none tabular-nums ${ring}`}
    >
      {numberFormat.format(count)}
    </span>
  ) : null;

const unreadLabel = (label: string, n: number) =>
  n > 0 ? `${label}, ${numberFormat.format(n)} unread` : label;

/**
 * The phone's bottom bar: Home, the user's first apps in their rail order (hidden apps skipped),
 * Search, and More, which lists every app in a sheet. Icons only; the name is for screen readers.
 * `hidden` while the keyboard is up: it stays mounted so Search can take focus back afterwards.
 */
export const PhoneTabBar: React.FC<{ hidden: boolean }> = ({ hidden }) => {
  const { appMode, activeModule, setActiveModule, setAppMode, setHomeInConversation, setSearchOpen, currentUser } = useAchilles();
  const { canAccess } = useAccess();
  const shellModules = useShellModules();
  const rail = useRailPrefs(currentUser.id, DEFAULT_RAIL_ORDER.filter((id) => shellModules.includes(id)));
  const getUnread = useAppUnread();
  const [moreOpen, setMoreOpen] = useState(false);
  // Browser back changes the page without a tap in the sheet, so the sheet follows the page.
  useEffect(() => setMoreOpen(false), [appMode, activeModule]);
  const barRef = useRef<HTMLDivElement>(null);
  useReserveCallWindowBottom(barRef, !hidden);

  const head: ModuleId[] = shellModules.includes('home') ? ['home'] : [];
  const tabs = [...head, ...rail.shown].slice(0, TAB_COUNT);
  const all: ModuleId[] = [...head, ...rail.order, ...(shellModules.includes('admin') ? (['admin'] as ModuleId[]) : [])];
  const current = appMode === 'prototype' ? activeModule : null;
  // Mail searches itself, so it needs no access to the app-wide search.
  const canSearch = canAccess('search') || current === 'mail';
  const moreActive = current !== null && !tabs.includes(current);
  const moreUnread = all.filter((id) => !tabs.includes(id)).some((id) => getUnread(id) > 0);

  const open = (id: ModuleId) => {
    setAppMode('prototype');
    setActiveModule(id);
    if (id === 'home') setHomeInConversation(false);
    setMoreOpen(false);
  };

  const tabClass =
    'group relative z-10 flex-1 h-full grid place-items-center outline-none cursor-pointer focus-visible:[&>span]:ring-2 focus-visible:[&>span]:ring-ring';
  const pillClass = (on: boolean) =>
    `relative h-10 w-12 grid place-items-center rounded-full transition-[color,transform] duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] group-active:scale-[0.9] motion-reduce:transition-none ${
      on ? 'text-brand-text' : 'text-fg-2'
    }`;
  // One highlight slides between tabs instead of each tab lighting up on its own.
  const slots = tabs.length + (canSearch ? 2 : 1);
  const activeIndex = moreActive ? slots - 1 : current ? tabs.indexOf(current) : -1;
  // In Mail, Search searches mail, as Gmail's does; elsewhere it opens the app-wide search.
  const searchButton = useRef<HTMLButtonElement>(null);
  const searched = useRef(false);
  const search = () => {
    searched.current = true;
    if (current === 'mail') openMailSearch();
    else setSearchOpen(true);
  };
  // The search field hid this bar, so nothing could hand focus back here when it closed. The mail
  // search stays open while its results are read, and its Cancel button goes away with it.
  const mailSearching = useMailSearchOpen();
  useEffect(() => {
    if (hidden || mailSearching || !searched.current) return;
    searched.current = false;
    const active = document.activeElement;
    if (!active || active === document.body || active.getClientRects().length === 0) {
      searchButton.current?.focus({ preventScroll: true });
    }
  }, [hidden, mailSearching]);

  return (
    // A floating glass pill, as on iOS: the page scrolls on behind it, with no strip of its own.
    <nav
      hidden={hidden}
      aria-label="Primary navigation"
      className="pointer-events-none absolute inset-x-0 bottom-0 z-30 px-4 pb-[max(env(safe-area-inset-bottom),12px)] select-none"
    >
      <div ref={barRef} className="pointer-events-auto relative flex h-[60px] items-stretch rounded-full bg-background/75 p-1 backdrop-blur-xl backdrop-saturate-150 shadow-(--bar-shadow)">
      {activeIndex >= 0 && (
        <span
          aria-hidden="true"
          className="absolute inset-y-1 left-1 rounded-full bg-rail-on transition-transform duration-[320ms] ease-[cubic-bezier(0.2,0.8,0.2,1)] motion-reduce:transition-none"
          style={{ width: `calc((100% - 8px) / ${slots})`, transform: `translateX(${activeIndex * 100}%)` }}
        />
      )}
      {tabs.map((id) => {
        const { label, Icon } = RAIL_ITEMS[id];
        const on = current === id;
        const unread = getUnread(id);
        return (
          <button
            key={id}
            type="button"
            onClick={() => open(id)}
            aria-label={unreadLabel(label, unread)}
            aria-current={on ? 'page' : undefined}
            className={tabClass}
          >
            <span className={pillClass(on)}>
              <Icon className="h-[22px] w-[22px]" />
              <Badge count={unread} ring="shadow-[0_0_0_2px_var(--background)]" />
            </span>
          </button>
        );
      })}

      {canSearch && (
        <button ref={searchButton} type="button" onClick={search} aria-label={current === 'mail' ? 'Search mail' : 'Search'} className={tabClass}>
          <span className={pillClass(false)}>
            <Search className="h-[22px] w-[22px]" />
          </span>
        </button>
      )}

      <Drawer.Root open={moreOpen} onOpenChange={setMoreOpen} direction="bottom" autoFocus>
        <Drawer.Trigger asChild>
          <button type="button" aria-label={moreUnread ? 'More apps, some unread' : 'More apps'} aria-current={moreActive ? 'page' : undefined} className={tabClass}>
            <span className={pillClass(moreActive)}>
              <LayoutGrid className="h-[22px] w-[22px]" />
              {moreUnread && (
                <span aria-hidden="true" className="absolute top-0.5 left-[calc(50%+7px)] h-2 w-2 rounded-full bg-badge shadow-[0_0_0_2px_var(--background)]" />
              )}
            </span>
          </button>
        </Drawer.Trigger>
        <Drawer.Portal>
          <Drawer.Overlay className="fixed inset-0 z-50 bg-black/40" />
          <Drawer.Content className="fixed inset-x-0 bottom-0 z-50 flex max-h-[86dvh] flex-col rounded-t-[22px] bg-background pb-[max(env(safe-area-inset-bottom),16px)] outline-none">
            <Drawer.Handle className="mx-auto mt-2 mb-1 h-[5px] w-9 shrink-0 rounded-full bg-border" />
            <Drawer.Title className="px-5 pt-2 pb-3 text-[17px] font-semibold text-foreground">Apps</Drawer.Title>
            <Drawer.Description className="sr-only">Every app you can open</Drawer.Description>
            <div className="grid grid-cols-4 gap-y-4 px-3 pb-2 overflow-y-auto">
              {all.map((id) => {
                const { label, Icon } = RAIL_ITEMS[id];
                const on = current === id;
                const unread = getUnread(id);
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => open(id)}
                    aria-label={unreadLabel(label, unread)}
                    aria-current={on ? 'page' : undefined}
                    className="group flex flex-col items-center gap-1.5 rounded-xl py-1 outline-none cursor-pointer focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span
                      className={`relative h-14 w-14 grid place-items-center rounded-2xl transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] group-active:scale-[0.94] motion-reduce:transition-none ${
                        on ? 'bg-rail-on text-brand-text' : 'bg-muted text-foreground'
                      }`}
                    >
                      <Icon className="h-6 w-6" />
                      <Badge count={unread} ring="shadow-[0_0_0_2px_var(--background)]" />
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
      </div>
    </nav>
  );
};
