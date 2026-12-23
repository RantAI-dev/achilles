import React, { useEffect, useState } from 'react';
import { ChevronDown, Clock } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../../components/ui/popover';
import { Select } from '../../components/ui/select';
import { formatHour, formatWorkingDaysLabel } from '../../lib/schedule';
import { useOwnHours } from './useOwnHours';

/** Half-hour steps from `from` to `to`, plus `keep` when it falls between steps (a profile's 08:15). */
export function hourOptions(from: number, to: number, keep?: number) {
  const values: number[] = [];
  for (let h = from; h <= to; h += 0.5) values.push(h);
  if (keep !== undefined && keep >= from && keep <= to && !values.includes(keep)) values.push(keep);
  return values.sort((x, y) => x - y).map((h) => ({ value: String(h), label: formatHour(h) }));
}

/**
 * The hours after a pick. End only offers times after the start; a start moved to or past the end
 * carries the end along, keeping the length of the day (capped at 24:00), as calendar apps do.
 */
export function nextHours(current: { start: number; end: number }, pick: { start?: number; end?: number }) {
  const start = pick.start ?? current.start;
  let end = pick.end ?? current.end;
  if (end <= start) end = Math.min(24, start + (current.end - current.start));
  if (end <= start) end = Math.min(24, start + 0.5);
  return { start, end };
}

interface WorkingHoursRowProps {
  company: { workStartHour: number; workEndHour: number; workingDays: number[] };
  /** False once the calendar is no longer the module on screen; the sidebar keeps it mounted. */
  live: boolean;
}

/**
 * The caller's own working hours. The week and day grids fold the hours outside them; the row
 * shows the hours on the person's profile (or the company's) until they pick their own here.
 */
export const WorkingHoursRow: React.FC<WorkingHoursRowProps> = ({ company, live }) => {
  const { hours, prefs, fallback, fallbackSource, setHours } = useOwnHours(company);
  const [open, setOpen] = useState(false);
  // Browser Back leaves the calendar without a press outside, so the popover has to close itself.
  useEffect(() => {
    if (!live) setOpen(false);
  }, [live]);
  const { start, end } = hours;
  const fallbackLabel = `${formatHour(fallback.start)}–${formatHour(fallback.end)}`;
  const fallbackName = fallbackSource === 'profile' ? 'profile' : 'company';

  const pick = (choice: { start?: number; end?: number }) => {
    const next = nextHours(hours, choice);
    // Picking the hours this browser would follow anyway goes back to following them.
    setHours(next.start === fallback.start && next.end === fallback.end ? null : next);
  };

  return (
    <PopoverRoot open={open && live} onOpenChange={setOpen}>
      <PopoverTrigger
        className="w-full h-8 flex items-center gap-2.5 rounded-md px-2 text-sm text-foreground hover:bg-sidebar-accent data-[popup-open]:bg-sidebar-accent transition-colors duration-150 min-w-0 outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`Working hours: ${formatHour(start)} to ${formatHour(end)}. Change`}
      >
        <Clock className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="flex-1 truncate text-left tabular-nums">
          {formatWorkingDaysLabel(company.workingDays)} · {formatHour(start)}–{formatHour(end)}
        </span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      </PopoverTrigger>
      <PopoverContent side="bottom" align="start" sideOffset={4} className="w-64 p-3" aria-label="Your working hours">
        <p className="text-sm font-medium text-foreground">Your working hours</p>
        <p className="mt-0.5 text-xs text-muted-foreground">Hours outside fold away in Week and Day</p>
        <div className="mt-3 flex items-end gap-2">
          <label className="flex-1 min-w-0">
            <span className="block pb-1 text-xs text-muted-foreground">Start</span>
            <Select
              value={String(start)}
              options={hourOptions(0, 23.5, start)}
              onValueChange={(v) => pick({ start: Number(v) })}
              aria-label="Start"
              size="sm"
              className="w-full"
            />
          </label>
          <span aria-hidden="true" className="h-8 flex items-center text-muted-foreground">
            –
          </span>
          <label className="flex-1 min-w-0">
            <span className="block pb-1 text-xs text-muted-foreground">End</span>
            <Select
              value={String(end)}
              options={hourOptions(Math.floor(start * 2) / 2 + 0.5, 24, end)}
              onValueChange={(v) => pick({ end: Number(v) })}
              aria-label="End"
              size="sm"
              className="w-full"
            />
          </label>
        </div>
        {prefs.hours ? (
          <Button variant="ghost" size="sm" className="mt-2 w-full justify-start" onClick={() => setHours(null)}>
            Use {fallbackName} hours ({fallbackLabel})
          </Button>
        ) : (
          <p className="mt-3 text-xs text-muted-foreground">{fallbackSource === 'profile' ? 'Following your profile hours' : 'Following company hours'}</p>
        )}
      </PopoverContent>
    </PopoverRoot>
  );
};
