import React, { useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { X } from 'lucide-react';
import type { RoomResponse } from '../../api/clients/calendar';
import { formatShortDate } from '../../lib/schedule';
import type { CalendarViewEvent } from './calendarMappers';
import { occurrenceKey } from './calendarOccurrence';
import { MonthEventItem } from './MonthEventItem';
import { EVENT_POPOVER_SURFACE } from './eventPopoverSurface';

interface MonthDayMoreProps {
  iso: string;
  hiddenCount: number;
  events: readonly CalendarViewEvent[];
  roomById: ReadonlyMap<string, RoomResponse>;
  selectedEventKey: string | null;
  onSelectEventKey: (key: string | null) => void;
  onEditEvent: (ev: CalendarViewEvent) => void;
}

/** "+N more" in a full month cell: lists the whole day in place, each row opening its event popover. */
export const MonthDayMore: React.FC<MonthDayMoreProps> = ({
  iso,
  hiddenCount,
  events,
  roomById,
  selectedEventKey,
  onSelectEventKey,
  onEditEvent,
}) => {
  const [open, setOpen] = useState(false);
  const label = formatShortDate(iso);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        onClick={(e) => e.stopPropagation()}
        className="w-full h-[21px] rounded-[5px] px-1 text-left text-xs font-medium text-muted-foreground tabular-nums hover:bg-muted hover:text-foreground transition-colors duration-150 cursor-pointer"
      >
        +{hiddenCount} more
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" sideOffset={-28} align="start" alignOffset={-8} className="z-30">
          <Popover.Popup
            aria-label={`Events on ${label}`}
            onClick={(e) => e.stopPropagation()}
            className={`${EVENT_POPOVER_SURFACE} w-[min(18rem,calc(100vw-1rem))] p-2`}
          >
            <div className="flex items-center gap-2 px-1 pb-1.5">
              <span className="text-[13px] font-semibold">{label}</span>
              <span className="text-xs text-muted-foreground tabular-nums">{events.length} events</span>
              <Popover.Close
                aria-label="Close"
                className="ml-auto grid h-6 w-6 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </Popover.Close>
            </div>
            <div className="space-y-0.5">
              {events.map((ev) => (
                <MonthEventItem
                  key={occurrenceKey(ev)}
                  event={ev}
                  triggerKey={`month-more-${iso}-${occurrenceKey(ev)}`}
                  selectedEventKey={selectedEventKey}
                  onSelectEventKey={onSelectEventKey}
                  roomById={roomById}
                  onEditEvent={onEditEvent}
                />
              ))}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
};
