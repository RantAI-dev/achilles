import React, { useEffect, useRef, useState } from 'react';
import { useReserveCallWindowBottom } from '../../../modules/calls/state/callWindowInset';
import { useMailSearchOpen } from '../../../modules/mail/mailSearchState';
import { useAchilles } from '../../../store/AchillesContext';
import type { BarItem } from '../railPrefs';
import { useAppUnread } from '../useAppUnread';
import { PhoneBarPill } from './PhoneBarPill';
import { PhoneMoreSheet } from './PhoneMoreSheet';
import { useMyPhoneBar, useOpenBarItem } from './useMyPhoneBar';

/**
 * The phone's bottom bar: the entries the user put on it, in their order (Home and Search
 * included, both movable and hideable), then More only when some shown entries do not fit; More
 * lists just those. Icons only; the name is for screen readers.
 * `hidden` while the keyboard is up: it stays mounted so Search can take focus back afterwards.
 */
export const PhoneTabBar: React.FC<{ hidden: boolean }> = ({ hidden }) => {
  const { appMode, activeModule } = useAchilles();
  const bar = useMyPhoneBar();
  const openItem = useOpenBarItem();
  const getAppUnread = useAppUnread();
  const getUnread = (id: BarItem) => (id === 'search' ? 0 : getAppUnread(id));
  const [moreOpen, setMoreOpen] = useState(false);
  // Browser back changes the page without a tap in the sheet, so the sheet follows the page.
  useEffect(() => setMoreOpen(false), [appMode, activeModule]);
  const barRef = useRef<HTMLDivElement>(null);
  useReserveCallWindowBottom(barRef, !hidden);

  const current = appMode === 'prototype' ? activeModule : null;
  const searchLabel = current === 'mail' ? 'Search mail' : 'Search';

  const searched = useRef(false);
  const pick = (id: BarItem) => {
    if (id === 'search') searched.current = true;
    openItem(id);
  };
  // The search field hid this bar, so nothing could hand focus back here when it closed. The mail
  // search stays open while its results are read, and its Cancel button goes away with it.
  const mailSearching = useMailSearchOpen();
  useEffect(() => {
    if (hidden || mailSearching || !searched.current) return;
    searched.current = false;
    const active = document.activeElement;
    if (active && active !== document.body && active.getClientRects().length > 0) return;
    const opener = (id: string) => barRef.current?.querySelector<HTMLElement>(`[data-bar-item="${id}"]`);
    (opener('search') ?? opener('more'))?.focus({ preventScroll: true });
  }, [hidden, mailSearching]);

  return (
    // A floating glass pill, as on iOS: the page scrolls on behind it, with no strip of its own.
    <nav
      hidden={hidden}
      aria-label="Primary navigation"
      className="pointer-events-none absolute inset-x-0 bottom-0 z-30 px-4 pb-[max(env(safe-area-inset-bottom),12px)] select-none"
    >
      <div ref={barRef}>
        <PhoneBarPill
          tabs={bar.tabs}
          current={current && bar.overflow.includes(current) ? 'more' : current}
          getUnread={getUnread}
          onPick={pick}
          searchLabel={searchLabel}
          moreUnread={bar.overflow.some((id) => getUnread(id) > 0)}
          more={
            bar.overflow.length > 0
              ? (button) => (
                  <PhoneMoreSheet
                    open={moreOpen}
                    onOpenChange={setMoreOpen}
                    trigger={button}
                    items={bar.overflow}
                    current={current}
                    searchLabel={searchLabel}
                    getUnread={getUnread}
                    onPick={pick}
                  />
                )
              : undefined
          }
        />
      </div>
    </nav>
  );
};
