import React from 'react';
import { Lock } from 'lucide-react';
import type { RoomResponse } from '../../api/clients/calendar';
import { CancelledEventBadge } from './CancelledEventBadge';
import type { CalendarViewEvent } from './calendarMappers';
import { isCancelledEvent } from './cancelledEvent';
import { SeriesMark } from './SeriesMark';

/** Below this height a card has room for one line only: the title, with the start time at the right. */
export const ONE_LINE_BELOW_PX = 36;

/** The text of an event or busy card: the title over "10:00–11:00 · Room A", or both on one line. */
export const TimelineCardBody: React.FC<{
  title: string;
  event: CalendarViewEvent | null;
  room: RoomResponse | undefined;
  oneLine: boolean;
  startLabel: string;
  rangeLabel: string;
  /** The filled card of the event going on now: its small text stays opaque, for contrast. */
  filled?: boolean;
}> = ({ title, event, room, oneLine, startLabel, rangeLabel, filled = false }) => {
  const soft = filled ? '' : 'opacity-85';
  const cancelled = event ? isCancelledEvent(event) : false;
  const place = room?.name ?? event?.location;
  const heading = (
    <span className="flex min-w-0 flex-1 items-center gap-1 text-xs font-semibold leading-4">
      {event ? <SeriesMark row={event} className="h-2.5 w-2.5 shrink-0" /> : <Lock className="h-3 w-3 shrink-0 opacity-75" />}
      <span className={`min-w-0 truncate ${cancelled ? 'line-through decoration-muted-foreground' : ''}`}>{title}</span>
      {cancelled && <CancelledEventBadge />}
    </span>
  );
  if (oneLine) {
    return (
      <span className="flex h-full min-w-0 items-center gap-1.5">
        {heading}
        {/* A busy card's title already carries the person's name, so it leaves the time to the grid.
            A narrow card keeps its title and leaves out the time. */}
        {event && <span className={`hidden shrink-0 text-[11px] leading-4 tabular-nums @min-[96px]:inline ${soft}`}>{startLabel}</span>}
      </span>
    );
  }
  return (
    <span className="flex min-w-0 flex-col">
      {heading}
      <span className={`truncate text-[11px] leading-4 tabular-nums ${soft}`}>
        {/* A narrow card shows the start only, rather than a cut-off range. */}
        {startLabel === rangeLabel ? (
          rangeLabel
        ) : (
          <>
            <span className="@min-[76px]:hidden">{startLabel}</span>
            <span className="hidden @min-[76px]:inline">{rangeLabel}</span>
          </>
        )}
        {place ? ` · ${place}` : ''}
      </span>
    </span>
  );
};
