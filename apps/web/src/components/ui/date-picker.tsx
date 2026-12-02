import React, { useEffect, useMemo, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { Calendar as CalendarIcon } from 'lucide-react';
import { cn } from '../../lib/cn';
import { formatShortDate, parseIsoDate, toIsoDate } from '../../lib/schedule';
import { Calendar, type CalendarHolidayMarker } from './calendar';

export interface DatePickerProps {
  value: string; // YYYY-MM-DD or ''
  onValueChange: (isoDate: string) => void;
  minDate?: string; // YYYY-MM-DD
  placeholder?: string;
  disabled?: boolean;
  clearable?: boolean;
  variant?: 'default' | 'cell';
  weekStartsOn?: 0 | 1;
  workingDays?: readonly number[];
  holidayByDate?: ReadonlyMap<string, CalendarHolidayMarker>;
  size?: 'sm' | 'md';
  className?: string;
  'aria-label'?: string;
}

export const DatePicker: React.FC<DatePickerProps> = ({
  value,
  onValueChange,
  minDate,
  placeholder = 'Pick a date',
  disabled = false,
  clearable = false,
  variant = 'default',
  weekStartsOn = 1,
  workingDays,
  holidayByDate,
  size = 'md',
  className,
  'aria-label': ariaLabel,
}) => {
  const [open, setOpen] = useState(false);

  const selectedDate = useMemo(
    () => (value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? parseIsoDate(value) : undefined),
    [value]
  );
  const [month, setMonth] = useState<Date>(() => selectedDate ?? new Date());

  useEffect(() => {
    if (selectedDate) {
      setMonth(selectedDate);
    }
  }, [value]); // eslint-disable-line react-hooks/exhaustive-deps

  const minDateObj = useMemo(() => {
    if (!minDate) return undefined;
    const d = parseIsoDate(minDate);
    d.setHours(0, 0, 0, 0);
    return d;
  }, [minDate]);

  const formattedLabel = useMemo(() => {
    if (!selectedDate) return null;
    return variant === 'cell'
      ? value
      : `${formatShortDate(value)}, ${selectedDate.getFullYear()}`;
  }, [selectedDate, value, variant]);

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        disabled={disabled}
        aria-label={ariaLabel}
        className={cn(
          variant === 'cell'
            ? 'inline-flex items-center justify-between gap-1.5 w-full h-full px-2.5 bg-transparent text-sm font-mono tabular-nums text-foreground select-none cursor-pointer transition-[background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-muted/35 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-60'
            : cn(
                'inline-flex items-center justify-between gap-2 rounded-md border border-border bg-background text-foreground select-none cursor-pointer tabular-nums',
                'transition-[transform,border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98]',
                'hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                'disabled:pointer-events-none disabled:opacity-50',
                size === 'sm' ? 'h-8 px-2.5 text-xs' : 'h-9 px-3 text-sm'
              ),
          className
        )}
      >
        <span className="inline-flex items-center gap-2 min-w-0 truncate">
          {variant !== 'cell' && (
            <CalendarIcon className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
          )}
          <span className={cn('truncate', !formattedLabel && 'text-muted-foreground')}>
            {formattedLabel ?? placeholder}
          </span>
        </span>
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner side="bottom" align="start" sideOffset={6} className="z-50">
          <Popover.Popup
            className={cn(
              'w-[264px] rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-3 outline-none',
              'origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]',
              'data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96]',
              'data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]'
            )}
          >
            <Calendar
              mode="single"
              selected={selectedDate}
              month={month}
              onMonthChange={setMonth}
              weekStartsOn={weekStartsOn}
              workingDays={workingDays}
              dimNonWorkingDays={Boolean(workingDays)}
              holidayByDate={holidayByDate}
              disabled={minDateObj ? { before: minDateObj } : undefined}
              onSelect={(next) => {
                if (!next) return;
                onValueChange(toIsoDate(next));
                setOpen(false);
              }}
            />
            {clearable && value && (
              <div className="mt-2 pt-2 border-t border-border flex justify-end">
                <button
                  type="button"
                  onClick={() => {
                    onValueChange('');
                    setOpen(false);
                  }}
                  className="text-xs font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                >
                  Clear date
                </button>
              </div>
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
};
