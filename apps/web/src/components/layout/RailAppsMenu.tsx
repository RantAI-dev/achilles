import React from 'react';
import { Popover } from '@base-ui/react/popover';
import { GripVertical, LayoutGrid } from 'lucide-react';
import { Reorder, useDragControls } from 'motion/react';
import type { ModuleId } from '../../types/achilles';
import { Switch } from '../ui/switch';
import { Tooltip } from '../ui/tooltip';
import { RAIL_ITEMS } from './railItems';
import type { useRailPrefs } from './railPrefs';

interface RailAppsMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rail: ReturnType<typeof useRailPrefs>;
  onOpenApp: (id: ModuleId) => void;
  /** A hidden app has unread messages, so the trigger carries a dot. */
  hiddenUnread: boolean;
  /**
   * The rail itself. The menu hangs off the rail, not off its own button, because hiding an app
   * moves that button up and the open menu would jump with it.
   */
  anchor: React.RefObject<HTMLElement | null>;
}

const AppRow: React.FC<{
  id: ModuleId;
  shown: boolean;
  onShow: (show: boolean) => void;
  onOpen: () => void;
}> = ({ id, shown, onShow, onOpen }) => {
  const controls = useDragControls();
  const { label, Icon } = RAIL_ITEMS[id];
  return (
    <Reorder.Item
      value={id}
      dragListener={false}
      dragControls={controls}
      className="relative flex items-center gap-1 rounded-lg bg-popover pr-1.5"
      whileDrag={{ scale: 1.02, boxShadow: '0 8px 24px -8px rgb(0 0 0 / 0.22)' }}
    >
      <span
        aria-hidden="true"
        onPointerDown={(e) => controls.start(e)}
        className="grid h-8 w-5 shrink-0 cursor-grab place-items-center text-fg-3 touch-none active:cursor-grabbing"
      >
        <GripVertical className="h-3.5 w-3.5" />
      </span>
      <button
        type="button"
        onClick={onOpen}
        className="flex h-8 min-w-0 flex-1 items-center gap-2.5 rounded-md px-1.5 text-left text-[13.5px] font-medium text-foreground outline-none transition-colors duration-150 hover:bg-hover cursor-pointer focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Icon className={`h-4 w-4 shrink-0 ${shown ? 'text-fg-2' : 'text-fg-3'}`} />
        <span className={`truncate ${shown ? '' : 'text-fg-2'}`}>{label}</span>
      </button>
      <Switch checked={shown} onCheckedChange={onShow} aria-label={`Show ${label} in the rail`} />
    </Reorder.Item>
  );
};

/**
 * The rail's apps menu: every app in rail order, with a grip to reorder it and a switch to show or
 * hide it. A click on a name opens that app, so hidden apps stay one click away.
 */
export const RailAppsMenu: React.FC<RailAppsMenuProps> = ({ open, onOpenChange, rail, onOpenApp, hiddenUnread, anchor }) => (
  <Popover.Root open={open} onOpenChange={onOpenChange}>
    <Tooltip content="Apps" side="right" sideOffset={4}>
      <Popover.Trigger
        aria-label={hiddenUnread ? 'Apps, a hidden app has unread messages' : 'Apps'}
        className="group h-10 w-11 shrink-0 grid place-items-center rounded-xl outline-none cursor-pointer focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span
          className={`relative h-9 w-10 grid place-items-center rounded-[10px] transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] group-active:scale-[0.94] ${
            open ? 'bg-rail-on text-foreground' : 'text-fg-3 group-hover:bg-canvas-hover group-hover:text-foreground'
          }`}
        >
          <LayoutGrid className="h-[18px] w-[18px]" />
          {hiddenUnread && (
            <span
              aria-hidden="true"
              className="absolute top-1.5 right-2 h-2 w-2 rounded-full bg-badge shadow-[0_0_0_2px_var(--canvas)]"
            />
          )}
        </span>
      </Popover.Trigger>
    </Tooltip>
    <Popover.Portal>
      <Popover.Positioner anchor={anchor} side="right" align="start" alignOffset={48} sideOffset={0} className="z-50">
        <Popover.Popup className="w-64 rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-xl outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:scale-[0.96] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.96] data-[ending-style]:opacity-0 motion-reduce:transition-none">
          <div className="flex h-8 items-center justify-between pl-2 pr-1">
            <Popover.Title className="text-[13px] font-semibold text-foreground">Apps</Popover.Title>
            {rail.customized && (
              <button
                type="button"
                onClick={rail.reset}
                className="h-7 rounded-md px-2 text-[12.5px] font-medium text-fg-2 outline-none transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer focus-visible:ring-2 focus-visible:ring-ring"
              >
                Reset
              </button>
            )}
          </div>
          <Reorder.Group axis="y" values={rail.order} onReorder={rail.setOrder} className="grid gap-0.5">
            {rail.order.map((id) => (
              <AppRow
                key={id}
                id={id}
                shown={!rail.hidden.has(id)}
                onShow={(show) => rail.setShown(id, show)}
                onOpen={() => {
                  onOpenApp(id);
                  onOpenChange(false);
                }}
              />
            ))}
          </Reorder.Group>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>
);
