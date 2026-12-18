import React from 'react';
import {
  DayPicker,
  type DayButtonProps,
  type DayPickerProps,
} from 'react-day-picker';
import { ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { cn } from '../../lib/cn';
import { toneClass } from '../../lib/calendarTone';
import { toIsoDate } from '../../lib/schedule';
import { buttonVariants } from './button';
import { Tooltip } from './tooltip';

export interface CalendarHolidayMarker {
  name: string;
  kind: 'public' | 'company';
}

export type CalendarProps = DayPickerProps & {
  compact?: boolean;
  holidayByDate?: ReadonlyMap<string, CalendarHolidayMarker>;
  eventDates?: ReadonlySet<string>;
  workingDays?: readonly number[];
  dimNonWorkingDays?: boolean;
  activeWeekDates?: readonly string[];
};

/** Browsing months picks nothing, so a menu or drawer around the calendar stays open. */
const MonthButton = (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props} data-keep-sheet />;

export function Calendar({
  className,
  classNames,
  showOutsideDays = true,
  compact = false,
  holidayByDate,
  eventDates,
  workingDays,
  dimNonWorkingDays = false,
  activeWeekDates,
  components: customComponents,
  ...props
}: CalendarProps) {
  const activeWeekSet = React.useMemo(
    () => (activeWeekDates && activeWeekDates.length > 0 ? new Set(activeWeekDates) : null),
    [activeWeekDates]
  );

  const cellSizeClass = compact ? 'h-7 w-7 max-w-full text-xs' : 'h-8 w-8 text-xs';

  const CalendarDayButton = React.useCallback(
    ({ day, modifiers, className: dayBtnClassName, children, ...btnProps }: DayButtonProps) => {
      const iso = toIsoDate(day.date);
      const holiday = holidayByDate?.get(iso);
      const hasEvent = eventDates?.has(iso) ?? false;
      const isNonWorking =
        Boolean(dimNonWorkingDays && workingDays && !workingDays.includes(day.date.getDay()));
      const isWeekActive = Boolean(activeWeekSet?.has(iso));
      const isSelected = Boolean(modifiers.selected);
      const isToday = Boolean(modifiers.today);
      const isOutside = Boolean(modifiers.outside);
      const isDisabled = Boolean(modifiers.disabled);

      // Notion Calendar style: today is a red square; in the compact sidebar
      // calendar the picked day and its week are a quiet grey, not navy.
      const stateClass = isToday
        ? 'bg-[var(--cal-today)] text-white font-semibold hover:bg-[var(--cal-today)]'
        : isSelected
          ? compact
            ? 'bg-accent text-foreground font-semibold hover:bg-accent'
            : 'bg-primary text-primary-foreground font-semibold hover:bg-primary/90 shadow-2xs'
          : cn(
              isWeekActive && 'bg-hover',
              isOutside || isNonWorking ? 'text-muted-foreground/55' : 'text-foreground',
              'hover:bg-accent hover:text-foreground'
            );
      const onSolid = isToday || (isSelected && !compact);

      const button = (
        <button
          {...btnProps}
          type="button"
          className={cn(
            'relative inline-flex items-center justify-center rounded-[6px] font-normal tabular-nums select-none cursor-pointer',
            'transition-[transform,background-color,color,box-shadow] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.95]',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
            isDisabled && 'opacity-35 pointer-events-none',
            cellSizeClass,
            stateClass,
            dayBtnClassName
          )}
        >
          <span className={cn((holiday || hasEvent) && '-translate-y-[1px]')}>{children}</span>
          {(holiday || hasEvent) && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute bottom-[3px] left-1/2 -translate-x-1/2 flex items-center gap-0.5"
            >
              {holiday && (
                <span
                  className={cn(
                    'h-1 w-1 rounded-full',
                    onSolid
                      ? 'bg-white'
                      : `bg-[var(--ce-bar)] ${toneClass(holiday.kind === 'public' ? 'red' : 'yellow')}`
                  )}
                />
              )}
              {hasEvent && (
                <span
                  className={cn(
                    'h-1 w-1 rounded-full',
                    onSolid ? 'bg-white/90' : 'bg-primary'
                  )}
                />
              )}
            </span>
          )}
        </button>
      );

      if (holiday) {
        return (
          <Tooltip
            content={`${holiday.kind === 'public' ? 'Public Holiday' : 'Company Off'}: ${holiday.name}`}
          >
            {button}
          </Tooltip>
        );
      }

      return button;
    },
    [holidayByDate, eventDates, dimNonWorkingDays, workingDays, activeWeekSet, cellSizeClass, compact]
  );

  return (
    <DayPicker
      showOutsideDays={showOutsideDays}
      className={cn('w-full select-none', className)}
      classNames={{
        root: 'w-full',
        months: 'relative flex flex-col gap-2 w-full',
        month: 'flex flex-col gap-1.5 w-full',
        month_caption: 'flex items-center justify-center h-7 px-8',
        caption_label: cn(
          'font-semibold text-foreground tracking-[-0.01em] tabular-nums truncate',
          compact ? 'text-xs' : 'text-sm'
        ),
        nav: 'absolute inset-x-0 top-0 h-7 flex items-center justify-between pointer-events-none z-10',
        button_previous: cn(
          buttonVariants({ variant: 'ghost', size: 'iconSm' }),
          compact ? 'h-6 w-6' : 'h-7 w-7',
          'pointer-events-auto text-muted-foreground hover:text-foreground'
        ),
        button_next: cn(
          buttonVariants({ variant: 'ghost', size: 'iconSm' }),
          compact ? 'h-6 w-6' : 'h-7 w-7',
          'pointer-events-auto text-muted-foreground hover:text-foreground'
        ),
        month_grid: 'w-full table-fixed border-collapse',
        weekdays: 'grid grid-cols-7 w-full',
        weekday:
          'text-[11px] font-medium text-muted-foreground text-center py-1 select-none',
        weeks: 'flex flex-col gap-0.5 w-full',
        week: 'grid grid-cols-7 w-full',
        day: 'flex items-center justify-center p-0 min-w-0',
        day_button: '',
        selected: '',
        today: '',
        outside: '',
        disabled: '',
        hidden: 'invisible',
        ...classNames,
      }}
      components={{
        Chevron: ({ orientation, className: iconClass }) => {
          if (orientation === 'left') {
            return <ChevronLeft className={cn('h-3.5 w-3.5', iconClass)} />;
          }
          if (orientation === 'right') {
            return <ChevronRight className={cn('h-3.5 w-3.5', iconClass)} />;
          }
          return <ChevronDown className={cn('h-3.5 w-3.5', iconClass)} />;
        },
        PreviousMonthButton: MonthButton,
        NextMonthButton: MonthButton,
        DayButton: CalendarDayButton,
        ...customComponents,
      }}
      {...props}
    />
  );
}
