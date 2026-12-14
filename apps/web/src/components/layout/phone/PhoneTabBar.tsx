import React, { useEffect, useRef, useState } from 'react';
import { useReserveCallWindowBottom } from '../../../modules/calls/state/callWindowInset';
import { useAchilles } from '../../../store/AchillesContext';
import { useAppUnread } from '../useAppUnread';
import { PhoneBarPill } from './PhoneBarPill';
import { PhoneMoreSheet } from './PhoneMoreSheet';
import { useMyPhoneBar, useOpenBarItem } from './useMyPhoneBar';

/**
 * The phone's bottom bar: the apps the user put on it, in their order (Home included, movable and
 * hideable like the rest), then More only when some shown apps do not fit; More lists just those.
 * Icons only; the name is for screen readers. `hidden` while the keyboard is up.
 */
export const PhoneTabBar: React.FC<{ hidden: boolean }> = ({ hidden }) => {
  const { appMode, activeModule } = useAchilles();
  const bar = useMyPhoneBar();
  const openItem = useOpenBarItem();
  const getUnread = useAppUnread();
  const [moreOpen, setMoreOpen] = useState(false);
  // Browser back changes the page without a tap in the sheet, so the sheet follows the page.
  useEffect(() => setMoreOpen(false), [appMode, activeModule]);
  const barRef = useRef<HTMLDivElement>(null);
  useReserveCallWindowBottom(barRef, !hidden);

  const current = appMode === 'prototype' ? activeModule : null;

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
          onPick={openItem}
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
                    getUnread={getUnread}
                    onPick={openItem}
                  />
                )
              : undefined
          }
        />
      </div>
    </nav>
  );
};
