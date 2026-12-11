import React from 'react';
import { Ban } from 'lucide-react';
import { cn } from '../../lib/cn';

/**
 * A compact cancelled marker for a struck-through event chip or row. The word shows
 * on chips at least 9rem wide (the chip is their container); below that only the Ban
 * icon shows, so a long title truncates around it instead of pushing it off the chip.
 * `wordAlways` keeps the word on wide rows that are not a sized chip: the Home
 * schedule rows and the day all-day chip (CalendarDayView), where the row is not a
 * sized container. The word text doubles as the accessible name at every width, so
 * the `title` tooltip is kept only on the icon-only form, never beside a visible word.
 */
export const CancelledEventBadge: React.FC<{ className?: string; wordAlways?: boolean }> = ({
  className,
  wordAlways = false,
}) => (
  <span
    title={wordAlways ? undefined : 'Cancelled'}
    className={cn(
      // Below a 5rem chip the border and padding drop away (month chips are the
      // container) so the icon alone leaves room for a truncated title.
      'inline-flex shrink-0 items-center gap-1 rounded border border-border bg-muted px-1 py-px text-muted-foreground @max-[5rem]:border-transparent @max-[5rem]:bg-transparent @max-[5rem]:px-0',
      className
    )}
  >
    <Ban aria-hidden="true" className="h-3 w-3 shrink-0" />
    <span
      className={
        wordAlways
          ? 'text-[10px] font-medium leading-tight'
          : 'sr-only text-[10px] font-medium leading-tight @min-[9rem]:not-sr-only'
      }
    >
      Cancelled
    </span>
  </span>
);
