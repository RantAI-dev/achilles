import React from 'react';
import { formatDayHeader } from '../../lib/schedule';
import { TODAY_BADGE } from '../../lib/calendarTone';
import type { CompanyHoliday } from '../../types/achilles';

/**
 * "Mon 14" on one line, or the weekday over the date in a narrow column (it sits in an @container).
 * The month is in the toolbar title, so the head does not repeat it.
 */
export const DayHead: React.FC<{ iso: string; isToday: boolean; isPast: boolean }> = ({ iso, isToday, isPast }) => {
  const { weekdayShort, dayNumber } = formatDayHeader(iso);
  return (
    <span className="flex flex-col items-center whitespace-nowrap @min-[68px]:flex-row @min-[68px]:gap-1.5">
      <span className={`text-[11px] leading-3.5 @min-[68px]:text-[13px] @min-[68px]:leading-5 ${isToday ? 'font-medium text-[var(--cal-today)]' : 'text-muted-foreground'}`}>
        {weekdayShort}
      </span>
      <span
        className={`inline-flex h-[22px] min-w-[22px] items-center justify-center px-1 text-[13px] font-semibold @min-[68px]:h-[26px] @min-[68px]:min-w-[26px] @min-[68px]:text-[15px] tabular-nums ${
          isToday ? TODAY_BADGE : isPast ? 'text-muted-foreground' : 'text-foreground'
        }`}
      >
        {dayNumber}
      </span>
    </span>
  );
};

/** A holiday, shown with the all-day events of its day. */
export const HolidayChip: React.FC<{ holiday: CompanyHoliday }> = ({ holiday }) => (
  <span
    title={`${holiday.kind === 'public' ? 'Public holiday' : 'Company day off'}: ${holiday.name}`}
    className={`block h-[22px] min-w-0 truncate rounded-[5px] px-2 text-xs font-medium leading-[22px] bg-[var(--ce-bg)] text-[var(--ce-text)] ${
      holiday.kind === 'public' ? 'cal-tone-red' : 'cal-tone-yellow'
    }`}
  >
    {holiday.name}
  </span>
);

/**
 * The current time across the grid: a faint line behind the events of every day, a solid one with a dot on
 * today. The time itself is on the pill in the hour column.
 */
export const NowLine: React.FC<{ topPx: number; isToday: boolean }> = ({ topPx, isToday }) =>
  isToday ? (
    <div data-now-line style={{ top: `${topPx}px` }} className="pointer-events-none absolute inset-x-0 z-20 flex h-0 items-center">
      <span className="-ml-[5px] h-2.5 w-2.5 shrink-0 rounded-full bg-foreground" />
      <span className="h-0.5 flex-1 bg-foreground" />
    </div>
  ) : (
    <div
      data-now-faint
      aria-hidden="true"
      style={{ top: `${topPx}px` }}
      className="pointer-events-none absolute inset-x-0 z-[5] h-px bg-foreground/25"
    />
  );
