import React from 'react';
import { ChevronLeft, GripVertical, LayoutGrid, RotateCcw } from 'lucide-react';
import { Reorder, useDragControls } from 'motion/react';
import { Drawer } from 'vaul';
import { useAchilles } from '../../../store/AchillesContext';
import { Switch } from '../../ui/switch';
import type { BarItem } from '../railPrefs';
import { useAppUnread } from '../useAppUnread';
import { barItemMeta, PhoneBarPill } from './PhoneBarPill';
import { BAR_SIZES } from './phoneBarPrefs';
import { useMyPhoneBar } from './PhoneTabBar';

const Row: React.FC<{
  id: BarItem;
  shown: boolean;
  /** The only entry still shown: switching it off would leave an empty bar. */
  last: boolean;
  /** The last entry on the bar: a dashed line under it marks where More begins. */
  lastOnBar: boolean;
  onShow: (show: boolean) => void;
  onOpen: () => void;
}> = ({ id, shown, last, lastOnBar, onShow, onOpen }) => {
  const controls = useDragControls();
  const { label, Icon } = barItemMeta(id);
  return (
    <Reorder.Item
      value={id}
      dragListener={false}
      dragControls={controls}
      className={`relative flex h-[52px] items-center gap-1 rounded-xl bg-background pr-2 ${lastOnBar ? 'mb-7' : ''}`}
      whileDrag={{ scale: 1.02, boxShadow: '0 10px 28px -10px rgb(0 0 0 / 0.25)' }}
    >
      <span
        aria-hidden="true"
        onPointerDown={(e) => controls.start(e)}
        className="grid h-11 w-8 shrink-0 cursor-grab place-items-center text-fg-3 touch-none active:cursor-grabbing"
      >
        <GripVertical className="h-4 w-4" />
      </span>
      <button
        type="button"
        onClick={onOpen}
        className="flex h-11 min-w-0 flex-1 items-center gap-3 rounded-lg px-1 text-left text-[15px] font-medium text-foreground outline-none transition-colors duration-150 active:bg-canvas-hover cursor-pointer focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Icon className={`h-5 w-5 shrink-0 ${shown ? 'text-fg-2' : 'text-fg-3'}`} />
        <span className={`truncate ${shown ? '' : 'text-fg-2'}`}>{label}</span>
        {id === 'search' && <span className="shrink-0 rounded-md bg-muted px-1.5 py-px text-[12px] font-normal text-fg-2">Phone only</span>}
      </button>
      <Switch checked={shown} disabled={last} onCheckedChange={onShow} aria-label={`Show ${label} on the bar`} />
      {lastOnBar && (
        <span aria-hidden="true" className="pointer-events-none absolute inset-x-2 -bottom-[22px] flex items-center gap-2 text-[12.5px] text-fg-3">
          <span className="h-px flex-1 border-t border-dashed border-border" />
          <LayoutGrid className="h-3.5 w-3.5" />
          In More
        </span>
      )}
    </Reorder.Item>
  );
};

/**
 * Settings → Bottom bar, a page of its own over the side drawer: how many entries fit, their order
 * and which are shown, with a preview drawn by the bar itself. "‹ Settings" returns to the drawer.
 */
export const PhoneBarSettings: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A tap on an entry's name opens it, so a hidden app stays one tap away. */
  onOpenEntry: (id: BarItem) => void;
}> = ({ open, onOpenChange, onOpenEntry }) => {
  const { appMode, activeModule } = useAchilles();
  const bar = useMyPhoneBar();
  const getUnread = useAppUnread();
  const current = appMode === 'prototype' ? activeModule : null;
  const lastOnBar = bar.overflow.length > 0 ? bar.tabs.at(-1) : undefined;
  const sizeIndex = (BAR_SIZES as readonly number[]).indexOf(bar.barSize);

  return (
    <Drawer.Root open={open} onOpenChange={onOpenChange} direction="right">
      <Drawer.Portal>
        {/* Radix hangs the scroll lock on the overlay: without one the sidebar's lock stays on top and eats every scroll here. */}
        <Drawer.Overlay className="fixed inset-0 z-50 bg-transparent" />
        <Drawer.Content
          data-own-page
          className="fixed inset-0 z-50 bg-sidebar outline-none"
        >
          {/* The scroll lives on an inner box: vaul gives the drawer touch-action none and a wide ::after,
              which on the drawer itself block touch scrolling and add a sideways scrollbar. */}
          <div className="h-full overflow-y-auto overflow-x-hidden overscroll-contain px-4 pt-[max(env(safe-area-inset-top),12px)] pb-[max(env(safe-area-inset-bottom),24px)]">
          <Drawer.Close className="-ml-2 flex h-11 items-center gap-0.5 rounded-lg pr-2 text-[15px] font-medium text-fg-2 outline-none cursor-pointer focus-visible:ring-2 focus-visible:ring-ring">
            <ChevronLeft aria-hidden="true" className="h-5 w-5" />
            Settings
          </Drawer.Close>
          <Drawer.Title className="mt-1 mb-4 text-[24px] font-semibold tracking-tight text-foreground">Bottom bar</Drawer.Title>
          <Drawer.Description className="sr-only">Choose how many apps fit on the bar, their order and which ones show</Drawer.Description>

          <div inert className="rounded-[22px] bg-background p-2.5 shadow-[0_0_0_1px_var(--border)]">
            <PhoneBarPill
              tabs={bar.tabs}
              current={current && bar.overflow.includes(current) ? 'more' : current}
              getUnread={(id) => (id === 'search' ? 0 : getUnread(id))}
              more={bar.overflow.length > 0 ? (button) => button : undefined}
              moreUnread={bar.overflow.some((id) => id !== 'search' && getUnread(id) > 0)}
            />
          </div>
          <p aria-live="polite" className="mx-1 mt-2 mb-5 text-[13px] text-fg-3">
            {bar.overflow.length > 0 ? `${bar.overflow.length} more in More` : `All ${bar.shown.length} apps fit · no More button`}
          </p>

          <p className="mx-1 mb-2 text-[13px] font-medium text-fg-3">Apps on the bar</p>
          <div role="group" aria-label="Apps on the bar" className="relative flex rounded-xl bg-muted p-[3px]">
            <span
              aria-hidden="true"
              className="absolute inset-y-[3px] left-[3px] rounded-[10px] bg-background shadow-[0_1px_3px_rgb(0_0_0/0.12)] transition-transform duration-[260ms] ease-[cubic-bezier(0.2,0.8,0.2,1)] motion-reduce:transition-none"
              style={{ width: `calc((100% - 6px) / ${BAR_SIZES.length})`, transform: `translateX(${sizeIndex * 100}%)` }}
            />
            {BAR_SIZES.map((n) => (
              <button
                key={n}
                type="button"
                aria-pressed={bar.barSize === n}
                onClick={() => bar.setBarSize(n)}
                className={`relative z-10 h-9 flex-1 rounded-[10px] text-[15px] font-medium tabular-nums outline-none transition-colors duration-200 cursor-pointer focus-visible:ring-2 focus-visible:ring-ring ${
                  bar.barSize === n ? 'text-foreground' : 'text-fg-2'
                }`}
              >
                {n}
              </button>
            ))}
          </div>

          <p className="mx-1 mt-6 mb-2 text-[13px] font-medium text-fg-3">Order · drag to reorder, switch off to hide</p>
          {/* data-vaul-no-drag: dragging a row reorders it; it must not also swipe the page shut. */}
          <Reorder.Group
            data-vaul-no-drag
            axis="y"
            values={bar.order}
            onReorder={bar.setOrder}
            className="rounded-2xl bg-background p-1 shadow-[0_0_0_1px_var(--border)]"
          >
            {bar.order.map((id) => (
              <Row
                key={id}
                id={id}
                shown={!bar.hidden.has(id)}
                last={bar.shown.length === 1 && !bar.hidden.has(id)}
                lastOnBar={id === lastOnBar}
                onShow={(show) => bar.setShown(id, show)}
                onOpen={() => onOpenEntry(id)}
              />
            ))}
          </Reorder.Group>

          <button
            type="button"
            onClick={bar.reset}
            disabled={!bar.customized}
            className="mt-4 flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-background text-[15px] font-medium text-foreground shadow-[0_0_0_1px_var(--border)] outline-none transition-opacity duration-150 cursor-pointer disabled:cursor-default disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <RotateCcw aria-hidden="true" className="h-4 w-4" />
            Reset to default
          </button>
          </div>
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
};
