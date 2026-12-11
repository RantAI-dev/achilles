import React, { useId, useLayoutEffect, useRef, useState } from 'react';
import { GripVertical, LayoutGrid, RotateCcw } from 'lucide-react';
import { MotionConfig, Reorder, useDragControls } from 'motion/react';
import { useAchilles } from '../../../store/AchillesContext';
import { Switch } from '../../ui/switch';
import type { BarItem } from '../railPrefs';
import { useAppUnread } from '../useAppUnread';
import { barItemMeta, PhoneBarPill, UnreadCount } from './PhoneBarPill';
import { BAR_SIZES } from './phoneBarPrefs';
import { PhonePage } from './PhonePage';
import { useMyPhoneBar } from './useMyPhoneBar';

const Row: React.FC<{
  id: BarItem;
  shown: boolean;
  /** The only entry still shown: switching it off would leave an empty bar. */
  last: boolean;
  /** The last entry on the bar: a dashed line under it marks where More begins. */
  lastOnBar: boolean;
  /** Unread messages of a hidden app, which no other place shows. */
  unread: number;
  hintId: string;
  onShow: (show: boolean) => void;
  onOpen: () => void;
  onMove: (delta: number) => void;
}> = ({ id, shown, last, lastOnBar, unread, hintId, onShow, onOpen, onMove }) => {
  const controls = useDragControls();
  const { label, Icon } = barItemMeta(id);
  return (
    <Reorder.Item
      value={id}
      // The grip is the tab stop and takes the arrow keys; Motion would make the whole row one too.
      tabIndex={-1}
      dragListener={false}
      dragControls={controls}
      className={`relative flex h-[52px] items-center gap-1 rounded-xl bg-background pr-2 ${lastOnBar ? 'mb-7' : ''}`}
      whileDrag={{ scale: 1.02, boxShadow: 'var(--bar-shadow)' }}
    >
      <button
        type="button"
        data-bar-grip={id}
        aria-label={`Move ${label}`}
        aria-describedby={hintId}
        onPointerDown={(e) => controls.start(e)}
        onKeyDown={(e) => {
          if (e.ctrlKey || e.metaKey || e.shiftKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
          e.preventDefault();
          onMove(e.key === 'ArrowUp' ? -1 : 1);
        }}
        className="grid h-11 w-10 shrink-0 cursor-grab place-items-center rounded-lg text-fg-3 outline-none touch-none active:cursor-grabbing focus-visible:ring-2 focus-visible:ring-ring"
      >
        <GripVertical className="h-4 w-4" />
      </button>
      <button
        type="button"
        onClick={onOpen}
        className="flex h-11 min-w-0 flex-1 items-center gap-3 rounded-lg px-1 text-left text-[15px] font-medium text-foreground outline-none transition-colors duration-150 active:bg-canvas-hover cursor-pointer focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Icon className={`h-5 w-5 shrink-0 ${shown ? 'text-fg-2' : 'text-fg-3'}`} />
        <span className={`truncate ${shown ? '' : 'text-fg-2'}`}>{label}</span>
        {id === 'search' && <span className="shrink-0 rounded-md bg-muted px-1.5 py-px text-[12px] font-normal text-fg-2">Phone only</span>}
        {!shown && <UnreadCount count={unread} label="unread" />}
      </button>
      <Switch
        checked={shown}
        disabled={last}
        onCheckedChange={onShow}
        aria-label={`Show ${label} on the bar`}
        className="after:absolute after:-inset-x-2 after:-inset-y-3 after:content-['']"
      />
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
  openerRef: React.RefObject<HTMLElement | null>;
}> = ({ open, onOpenChange, onOpenEntry, openerRef }) => {
  const { appMode, activeModule } = useAchilles();
  const bar = useMyPhoneBar();
  const getAppUnread = useAppUnread();
  const getUnread = (id: BarItem) => (id === 'search' ? 0 : getAppUnread(id));
  const current = appMode === 'prototype' ? activeModule : null;
  const lastOnBar = bar.overflow.length > 0 ? bar.tabs.at(-1) : undefined;
  const sizeIndex = (BAR_SIZES as readonly number[]).indexOf(bar.barSize);

  const hintId = useId();
  const listRef = useRef<HTMLUListElement>(null);
  const [announcement, setAnnouncement] = useState('');
  // Moving a row re-inserts it, which drops focus from its grip.
  const movedRef = useRef<BarItem | null>(null);
  useLayoutEffect(() => {
    const id = movedRef.current;
    movedRef.current = null;
    if (id) listRef.current?.querySelector<HTMLElement>(`[data-bar-grip="${id}"]`)?.focus();
  });
  const move = (id: BarItem, delta: number) => {
    const from = bar.order.indexOf(id);
    const to = from + delta;
    if (to < 0 || to >= bar.order.length) return;
    const next = [...bar.order];
    next.splice(from, 1);
    next.splice(to, 0, id);
    movedRef.current = id;
    bar.setOrder(next);
    setAnnouncement(`${barItemMeta(id).label} moved to position ${to + 1} of ${next.length}`);
  };

  return (
    <PhonePage
      open={open}
      onOpenChange={onOpenChange}
      back="Settings"
      title="Bottom bar"
      description="Choose how many apps fit on the bar, their order and which ones show"
      openerRef={openerRef}
    >
      <div inert className="rounded-[22px] bg-background p-2.5 shadow-[0_0_0_1px_var(--border)]">
        <PhoneBarPill
          tabs={bar.tabs}
          current={current && bar.overflow.includes(current) ? 'more' : current}
          getUnread={getUnread}
          more={bar.overflow.length > 0 ? (button) => button : undefined}
          moreUnread={bar.overflow.some((id) => getUnread(id) > 0)}
        />
      </div>
      <p aria-live="polite" className="mx-1 mt-2 mb-5 text-[13px] text-fg-3">
        {bar.overflow.length > 0 ? `${bar.overflow.length} more in More` : 'Everything fits · no More button'}
      </p>

      <p className="mx-1 mb-2 text-[13px] font-medium text-fg-3">Buttons on the bar</p>
      <div role="group" aria-label="Buttons on the bar" className="relative flex rounded-xl bg-muted p-[3px]">
        <span
          aria-hidden="true"
          className="absolute inset-y-[3px] left-[3px] rounded-[10px] bg-background shadow-xs transition-transform duration-[260ms] ease-[cubic-bezier(0.2,0.8,0.2,1)] motion-reduce:transition-none"
          style={{ width: `calc((100% - 6px) / ${BAR_SIZES.length})`, transform: `translateX(${sizeIndex * 100}%)` }}
        />
        {BAR_SIZES.map((n) => (
          <button
            key={n}
            type="button"
            aria-pressed={bar.barSize === n}
            onClick={() => bar.setBarSize(n)}
            className={`relative z-10 h-10 flex-1 rounded-[10px] text-[15px] font-medium tabular-nums outline-none transition-colors duration-200 cursor-pointer focus-visible:ring-2 focus-visible:ring-ring ${
              bar.barSize === n ? 'text-foreground' : 'text-fg-2'
            }`}
          >
            {n}
          </button>
        ))}
      </div>

      <p className="mx-1 mt-6 mb-2 text-[13px] font-medium text-fg-3">Order · drag to reorder, switch off to hide</p>
      <p id={hintId} className="sr-only">Press the up or down arrow key to move it</p>
      <div role="status" aria-live="polite" className="sr-only">{announcement}</div>
      {/* data-vaul-no-drag: dragging a row reorders it; it must not also swipe the page shut. */}
      <MotionConfig reducedMotion="user">
        <Reorder.Group
          ref={listRef}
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
              unread={getUnread(id)}
              hintId={hintId}
              onMove={(delta) => move(id, delta)}
              onShow={(show) => bar.setShown(id, show)}
              onOpen={() => onOpenEntry(id)}
            />
          ))}
        </Reorder.Group>
      </MotionConfig>

      <button
        type="button"
        onClick={bar.reset}
        disabled={!bar.customized}
        className="mt-4 flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-background text-[15px] font-medium text-foreground shadow-[0_0_0_1px_var(--border)] outline-none transition-opacity duration-150 cursor-pointer disabled:cursor-default disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-ring"
      >
        <RotateCcw aria-hidden="true" className="h-4 w-4" />
        Reset to default
      </button>
    </PhonePage>
  );
};
