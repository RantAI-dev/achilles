import React from 'react';
import { Popover } from '@base-ui/react/popover';
import type { RoomResponse } from '../../api/clients/calendar';
import { formatHour } from '../../lib/schedule';
import { cn } from '../../lib/cn';
import { COLOR_BAR, COLOR_STYLES } from './CalendarTimelineItems';
import type { CalendarViewEvent } from './calendarMappers';
import { CancelledEventBadge } from './CancelledEventBadge';
import { CANCELLED_CHIP_CLASS, isCancelledEvent } from './cancelledEvent';
import { EventPopoverBody } from './EventPopoverContent';
import { EVENT_POPOVER_SURFACE } from './eventPopoverSurface';
import { SeriesMark } from './SeriesMark';

const PRESS = 'transition-[transform,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer';

/** How an all-day bar meets the bars of the same event in the cells beside it. */
export interface BarJoin {
  left: boolean;
  right: boolean;
}

interface MonthEventItemProps {
  event: CalendarViewEvent;
  triggerKey: string;
  selectedEventKey: string | null;
  onSelectEventKey: (key: string | null) => void;
  roomById: ReadonlyMap<string, RoomResponse>;
  onEditEvent: (ev: CalendarViewEvent) => void;
  /** All-day bars only: joined sides reach into the next cell and hide the title, so a span reads as one bar. */
  join?: BarJoin;
}

/**
 * One event in the month grid, Notion Calendar style: a timed event is a plain row (colour dot,
 * title, time at the end); an all-day event is a filled bar. Below a 6rem cell the time gives its
 * width to the title and the dot narrows to a bar; the time stays first in the accessible name.
 */
export const MonthEventItem: React.FC<MonthEventItemProps> = ({
  event: ev,
  triggerKey,
  selectedEventKey,
  onSelectEventKey,
  roomById,
  onEditEvent,
  join,
}) => {
  const cancelled = isCancelledEvent(ev);
  const joinLeft = !!join?.left;
  const joinRight = !!join?.right;

  const body = ev.isAllDay ? (
    <span
      className={cn(
        'flex items-center gap-1 px-1.5 min-w-0 w-full @max-[6rem]:px-0.5',
        joinLeft && 'text-transparent'
      )}
    >
      <span className="sr-only">All day</span>
      <span className={`truncate flex-1 min-w-0 @max-[6rem]:[text-overflow:clip] ${cancelled ? 'line-through decoration-muted-foreground' : ''}`}>
        <span className="@max-[6rem]:sr-only"><SeriesMark row={ev} /></span>
        {ev.title}
      </span>
      {cancelled && <CancelledEventBadge />}
    </span>
  ) : (
    <span className="flex items-center gap-1.5 px-1 min-w-0 w-full @max-[6rem]:px-0.5 @max-[6rem]:gap-0.5">
      <span data-event-colour className={cn('h-1.5 w-1.5 rounded-full shrink-0 @max-[6rem]:h-3 @max-[6rem]:w-[3px]', cancelled ? 'bg-muted-foreground/50' : COLOR_BAR[ev.color])} />
      <span className="order-last text-[11px] text-muted-foreground tabular-nums shrink-0 @max-[6rem]:sr-only">
        {formatHour(ev.startHour)}
      </span>
      <span
        className={`truncate flex-1 min-w-0 @max-[6rem]:[text-overflow:clip] ${cancelled ? 'line-through decoration-muted-foreground text-muted-foreground' : 'text-foreground'}`}
      >
        <span className="@max-[6rem]:sr-only"><SeriesMark row={ev} /></span>
        {ev.title}
      </span>
      {cancelled && <CancelledEventBadge />}
    </span>
  );

  const triggerClass = ev.isAllDay
    ? cn(
        '@container relative flex h-5 w-full items-center rounded-[5px] border text-left text-xs font-medium',
        PRESS,
        cancelled ? CANCELLED_CHIP_CLASS : COLOR_STYLES[ev.color],
        // A joined side reaches over the cell padding (6px) and border (1px) to meet the next bar.
        joinLeft && 'z-[1] -ml-[7px] w-[calc(100%+7px)] rounded-l-none border-l-0',
        joinRight && 'z-[1] -mr-[7px] w-[calc(100%+7px)] rounded-r-none border-r-0',
        joinLeft && joinRight && 'w-[calc(100%+14px)]'
      )
    : cn('@container flex h-[21px] w-full items-center rounded-[5px] text-left text-xs hover:bg-muted', PRESS);

  return (
    <Popover.Root
      open={selectedEventKey === triggerKey}
      onOpenChange={(open) => onSelectEventKey(open ? triggerKey : null)}
    >
      <Popover.Trigger onClick={(e) => e.stopPropagation()} className={triggerClass}>
        {body}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="right" sideOffset={8} align="start" className="z-40">
          <Popover.Popup onClick={(e) => e.stopPropagation()} className={EVENT_POPOVER_SURFACE}>
            <EventPopoverBody
              event={ev}
              roomById={roomById}
              onClose={() => onSelectEventKey(null)}
              onEdit={onEditEvent}
            />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
};

/** Events of one day in month order: all-day first (earliest start, then longest span), then timed by start. */
export function sortDayEvents(events: readonly CalendarViewEvent[]): CalendarViewEvent[] {
  const spanStart = (e: CalendarViewEvent) => e.startOn ?? e.date;
  const spanEnd = (e: CalendarViewEvent) => e.endOn ?? spanStart(e);
  return [...events].sort((a, b) => {
    if (a.isAllDay !== b.isAllDay) return a.isAllDay ? -1 : 1;
    if (a.isAllDay) {
      return spanStart(a).localeCompare(spanStart(b)) || spanEnd(b).localeCompare(spanEnd(a)) || a.id.localeCompare(b.id);
    }
    return a.startHour - b.startHour;
  });
}
