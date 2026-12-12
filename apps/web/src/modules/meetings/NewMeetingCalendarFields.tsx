import React, { useMemo } from 'react';
import { Calendar as CalendarIcon } from 'lucide-react';
import { useOrgCalendarSettings } from '../../api/queries/useCalendar';
import { DatePicker } from '../../components/ui/date-picker';
import { Select } from '../../components/ui/select';
import { Switch } from '../../components/ui/switch';
import { getStartTimeOptions, getTimezoneIana } from '../../lib/schedule';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import { useCalendarTodayIso } from '../calendar/useCalendarTodayIso';
import type { CompanyHoliday } from '../../types/achilles';

interface NewMeetingCalendarFieldsProps {
  isInstant: boolean;
  date: string;
  onDateChange: (iso: string) => void;
  startHour: string;
  onStartHourChange: (hour: string) => void;
  addToCalendar: boolean;
  onAddToCalendarChange: (on: boolean) => void;
}

/** Keeps a stored start hour inside the org's work hours, which may have changed since it was picked. */
export function resolveStartHour(startHour: string, options: { value: string }[], workStartHour: number): string {
  return options.some((o) => o.value === startHour) ? startHour : (options[0]?.value ?? String(workStartHour));
}

export const NewMeetingCalendarFields: React.FC<NewMeetingCalendarFieldsProps> = ({
  isInstant,
  date,
  onDateChange,
  startHour,
  onStartHourChange,
  addToCalendar,
  onAddToCalendarChange,
}) => {
  const calSettings = useOrgCalendarSettings();
  const { workStartHour, workEndHour } = calSettings;
  const zoneToday = useCalendarTodayIso(getTimezoneIana(useCalendarUiStore((s) => s.primaryTimezone)));
  const startTimeOptions = useMemo(
    () => getStartTimeOptions(workStartHour, workEndHour, Number(startHour)),
    [workStartHour, workEndHour, startHour]
  );
  const holidayByDate = useMemo(() => {
    const map = new Map<string, CompanyHoliday>();
    calSettings.holidays.forEach((h) => map.set(h.date, h));
    return map;
  }, [calSettings.holidays]);

  return (
    <>
      {(!isInstant || addToCalendar) && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <span className="text-xs font-medium text-foreground block">Date</span>
            <DatePicker
              value={date}
              onValueChange={onDateChange}
              minDate={zoneToday}
              todayIso={zoneToday}
              disabled={isInstant}
              weekStartsOn={calSettings.weekStartsOn}
              workingDays={calSettings.workingDays}
              holidayByDate={holidayByDate}
              aria-label="Meeting date"
              className="w-full"
            />
          </div>
          <div className="space-y-1.5">
            <span className="text-xs font-medium text-foreground block">Start Time</span>
            <Select
              value={resolveStartHour(startHour, startTimeOptions, workStartHour)}
              onValueChange={onStartHourChange}
              options={startTimeOptions}
              aria-label="Meeting start time"
              className="w-full"
            />
          </div>
        </div>
      )}

      <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/35 px-3.5 py-2.5">
        <label htmlFor="new-meeting-calendar" className="flex items-center gap-2.5 min-w-0 cursor-pointer">
          <div className="h-7 w-7 rounded-md border border-primary/25 bg-primary/10 text-primary flex items-center justify-center shrink-0">
            <CalendarIcon className="h-3.5 w-3.5" />
          </div>
          <div className="min-w-0">
            <p className="text-xs font-medium text-foreground">Add to Calendar (Work Week)</p>
            <p className="text-[11px] text-muted-foreground truncate">
              Blocks this time on your Work Week calendar
            </p>
          </div>
        </label>
        <Switch
          id="new-meeting-calendar"
          checked={addToCalendar}
          onCheckedChange={onAddToCalendarChange}
          aria-label="Add to Calendar (Work Week)"
        />
      </div>
    </>
  );
};
