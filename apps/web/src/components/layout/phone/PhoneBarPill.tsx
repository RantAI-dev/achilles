import React from 'react';
import { LayoutGrid, Search } from 'lucide-react';
import { RAIL_ITEMS } from '../railItems';
import type { BarItem } from '../railPrefs';

const numberFormat = new Intl.NumberFormat('en-US');

export const UnreadBadge: React.FC<{ count: number }> = ({ count }) =>
  count > 0 ? (
    <span
      aria-hidden="true"
      className="absolute -top-1 left-[calc(50%+4px)] h-[18px] min-w-[18px] px-[5px] grid place-items-center rounded-full bg-badge text-badge-foreground text-[11px] font-semibold leading-none tabular-nums shadow-[0_0_0_2px_var(--background)]"
    >
      {numberFormat.format(count)}
    </span>
  ) : null;

/** The same count inside a row of text. */
export const UnreadCount: React.FC<{ count: number; label: string }> = ({ count, label }) =>
  count > 0 ? (
    <span className="h-[18px] min-w-[18px] px-[5px] grid shrink-0 place-items-center rounded-full bg-badge text-badge-foreground text-[11px] font-semibold leading-none tabular-nums">
      {numberFormat.format(count)}
      <span className="sr-only"> {label}</span>
    </span>
  ) : null;

export const unreadLabel = (label: string, n: number) => (n > 0 ? `${label}, ${numberFormat.format(n)} unread` : label);

export const barItemMeta = (id: BarItem) => (id === 'search' ? { label: 'Search', Icon: Search } : RAIL_ITEMS[id]);

interface PhoneBarPillProps {
  tabs: BarItem[];
  /** The entry lit by the sliding highlight; 'more' when the open app sits in More. */
  current: BarItem | 'more' | null;
  getUnread: (id: BarItem) => number;
  onPick?: (id: BarItem) => void;
  searchLabel?: string;
  /** The More button, when some entries do not fit; the caller wraps it in its sheet trigger. */
  more?: (button: React.ReactElement) => React.ReactNode;
  moreUnread?: boolean;
}

const TAB = 'group relative z-10 flex-1 h-full grid place-items-center outline-none cursor-pointer focus-visible:[&>span]:ring-2 focus-visible:[&>span]:ring-ring';
const pill = (on: boolean) =>
  `relative h-10 w-12 grid place-items-center rounded-full transition-[color,transform] duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] group-active:scale-[0.9] motion-reduce:transition-none ${
    on ? 'text-brand-text' : 'text-fg-2'
  }`;

/**
 * The glass pill of the phone's bottom bar. The tab bar and the Bottom bar settings preview draw
 * the same one, so the preview is exactly what the user will get.
 */
export const PhoneBarPill: React.FC<PhoneBarPillProps> = ({ tabs, current, getUnread, onPick, searchLabel, more, moreUnread }) => {
  // One highlight slides between tabs instead of each tab lighting up on its own.
  const slots = tabs.length + (more ? 1 : 0);
  const activeIndex = current === 'more' ? (more ? slots - 1 : -1) : current ? tabs.indexOf(current) : -1;
  const moreButton = (
    <button type="button" data-bar-item="more" aria-label={moreUnread ? 'More apps, some unread' : 'More apps'} aria-current={current === 'more' ? 'page' : undefined} className={TAB}>
      <span className={pill(current === 'more')}>
        <LayoutGrid className="h-[22px] w-[22px]" />
        {moreUnread && (
          <span aria-hidden="true" className="absolute top-0.5 left-[calc(50%+7px)] h-2 w-2 rounded-full bg-badge shadow-[0_0_0_2px_var(--background)]" />
        )}
      </span>
    </button>
  );

  return (
    <div className="pointer-events-auto relative flex h-[60px] items-stretch rounded-full bg-background/75 p-1 backdrop-blur-xl backdrop-saturate-150 shadow-(--bar-shadow)">
      {activeIndex >= 0 && (
        <span
          aria-hidden="true"
          className="absolute inset-y-1 left-1 rounded-full bg-rail-on transition-[transform,width] duration-[320ms] ease-[cubic-bezier(0.2,0.8,0.2,1)] motion-reduce:transition-none"
          style={{ width: `calc((100% - 8px) / ${slots})`, transform: `translateX(${activeIndex * 100}%)` }}
        />
      )}
      {tabs.map((id) => {
        const { label, Icon } = barItemMeta(id);
        const on = current === id;
        const unread = getUnread(id);
        return (
          <button
            key={id}
            type="button"
            data-bar-item={id}
            onClick={() => onPick?.(id)}
            aria-label={id === 'search' ? (searchLabel ?? label) : unreadLabel(label, unread)}
            aria-current={on ? 'page' : undefined}
            className={TAB}
          >
            <span className={pill(on)}>
              <Icon className="h-[22px] w-[22px]" />
              <UnreadBadge count={unread} />
            </span>
          </button>
        );
      })}
      {more?.(moreButton)}
    </div>
  );
};
