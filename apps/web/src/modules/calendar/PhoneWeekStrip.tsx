import React from 'react';
import { cn } from '../../lib/cn';
import { formatShortDate, getWeekday, type MonthGridCell } from '../../lib/schedule';

interface PhoneWeekStripProps {
  weekDates: readonly string[];
  monthCells: readonly MonthGridCell[];
  expanded: boolean;
  onToggle: () => void;
  activeIso: string;
  todayIso: string;
  workingDays: readonly number[];
  hasItems: (iso: string) => boolean;
  onPick: (iso: string) => void;
}

const WEEKDAY_INITIAL = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

/**
 * The days above the phone agenda: one week, or the whole month after a tap on the handle below
 * it. Today is red; the day the list is on has a soft fill, red when it is today.
 */
export const PhoneWeekStrip: React.FC<PhoneWeekStripProps> = ({
  weekDates,
  monthCells,
  expanded,
  onToggle,
  activeIso,
  todayIso,
  workingDays,
  hasItems,
  onPick,
}) => {
  const cells = expanded
    ? monthCells.map((c) => ({ iso: c.iso, day: c.dayNumber, out: !c.inCurrentMonth }))
    : weekDates.map((iso) => ({ iso, day: Number(iso.slice(8)), out: false }));
  return (
    <div className="shrink-0 border-b border-border px-2" data-phone-days>
      <div className="grid grid-cols-7 text-center text-[11px] text-muted-foreground" aria-hidden="true">
        {weekDates.map((iso) => (
          <span key={iso} className="h-5 leading-5">{WEEKDAY_INITIAL[getWeekday(iso)]}</span>
        ))}
      </div>
      <div className="grid grid-cols-7" role="group" aria-label={expanded ? 'Month' : 'Week'}>
        {cells.map((c) => {
          const isToday = c.iso === todayIso;
          const isActive = c.iso === activeIso;
          const off = !workingDays.includes(getWeekday(c.iso));
          return (
            <button
              key={c.iso}
              type="button"
              aria-pressed={isActive}
              aria-label={formatShortDate(c.iso)}
              onClick={() => onPick(c.iso)}
              className="flex h-[46px] cursor-pointer flex-col items-center justify-center gap-1 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span
                className={cn(
                  'grid h-[32px] w-[34px] place-items-center rounded-[10px] text-[16px] font-semibold tabular-nums transition-[background-color,color] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)]',
                  isToday && isActive
                    ? 'bg-[var(--cal-today)] text-white'
                    : isToday
                      ? 'text-[var(--cal-today)]'
                      : cn(isActive && 'bg-muted', c.out ? 'font-medium text-muted-foreground/55' : off ? 'text-muted-foreground' : 'text-foreground')
                )}
              >
                {c.day}
              </span>
              <i
                aria-hidden="true"
                className={cn('h-1 w-1 rounded-full bg-muted-foreground/70', !hasItems(c.iso) && 'invisible')}
              />
            </button>
          );
        })}
      </div>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        aria-label={expanded ? 'Show one week' : 'Show the month'}
        className="group relative block h-[18px] w-full cursor-pointer outline-none"
      >
        <span className="absolute top-[6px] left-1/2 h-1 w-9 -translate-x-1/2 rounded-full bg-border transition-colors duration-150 group-hover:bg-muted-foreground/60 group-focus-visible:bg-ring" />
      </button>
    </div>
  );
};
