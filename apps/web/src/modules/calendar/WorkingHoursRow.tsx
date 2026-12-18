import React from 'react';
import { ChevronDown, Clock } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../../components/ui/popover';
import { Select } from '../../components/ui/select';
import { formatHour, formatWorkingDaysLabel } from '../../lib/schedule';
import { useActingCaller } from '../../store/useActingCaller';
import { useWorkHoursPrefs } from './workHoursPrefs';

const START_OPTIONS = Array.from({ length: 24 }, (_, h) => ({ value: String(h), label: formatHour(h) }));
const END_OPTIONS = Array.from({ length: 24 }, (_, i) => ({ value: String(i + 1), label: formatHour(i + 1) }));

interface WorkingHoursRowProps {
  company: { workStartHour: number; workEndHour: number; workingDays: number[] };
}

/**
 * The caller's own working hours. The week and day grids fold the hours outside them; the row
 * shows the company's hours until the person picks their own.
 */
export const WorkingHoursRow: React.FC<WorkingHoursRowProps> = ({ company }) => {
  const { id: callerId } = useActingCaller();
  const { prefs, setHours } = useWorkHoursPrefs(callerId);
  const start = prefs.hours?.start ?? company.workStartHour;
  const end = prefs.hours?.end ?? company.workEndHour;
  const companyLabel = `${formatHour(company.workStartHour)}–${formatHour(company.workEndHour)}`;

  const pick = (nextStart: number, nextEnd: number) => {
    // An end at or before the start would leave no working hours; keep at least one.
    const fixedEnd = nextEnd > nextStart ? nextEnd : Math.min(24, nextStart + 1);
    const fixedStart = Math.min(nextStart, fixedEnd - 1);
    if (fixedStart === company.workStartHour && fixedEnd === company.workEndHour) setHours(null);
    else setHours({ start: fixedStart, end: fixedEnd });
  };

  return (
    <PopoverRoot>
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
              options={START_OPTIONS}
              onValueChange={(v) => pick(Number(v), end)}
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
              options={END_OPTIONS}
              onValueChange={(v) => pick(start, Number(v))}
              aria-label="End"
              size="sm"
              className="w-full"
            />
          </label>
        </div>
        {prefs.hours ? (
          <Button variant="ghost" size="sm" className="mt-2 w-full justify-start" onClick={() => setHours(null)}>
            Use company hours ({companyLabel})
          </Button>
        ) : (
          <p className="mt-3 text-xs text-muted-foreground">Following company hours</p>
        )}
      </PopoverContent>
    </PopoverRoot>
  );
};
