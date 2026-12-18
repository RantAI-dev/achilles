import React from 'react';
import { useActingCaller } from '../../store/useActingCaller';
import { useOwnHours } from './useOwnHours';
import { AlertTriangle } from 'lucide-react';
import type { CompanyHoliday, OrganizationCalendarSettings } from '../../types/achilles';
import { DatePicker } from '../../components/ui/date-picker';
import { Select, type SelectOption } from '../../components/ui/select';
import { Switch } from '../../components/ui/switch';
import { getTimezoneIana } from '../../lib/schedule';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import { useCalendarTodayIso } from './useCalendarTodayIso';

interface EventFormWhenProps {
  isAllDay: boolean;
  onToggleAllDay: (next: boolean) => void;
  eventDate: string;
  endDate: string;
  setEventDate: (date: string) => void;
  setEndDate: (date: string) => void;
  startHour: string;
  onStartHourChange: (next: string) => void;
  startTimeOptions: SelectOption<string>[];
  duration: string;
  setDuration: (next: string) => void;
  availableDurationOptions: SelectOption<string>[];
  calSettings: OrganizationCalendarSettings;
  holidayByDate: ReadonlyMap<string, CompanyHoliday>;
  selectedDateHoliday: CompanyHoliday | undefined;
  selectedDateIsWorking: boolean;
  fieldErrors: Record<string, string>;
}

/** The all-day switch, the date and time pickers, and the holiday or off-day notice of the event form. */
export const EventFormWhen: React.FC<EventFormWhenProps> = ({
  isAllDay,
  onToggleAllDay,
  eventDate,
  endDate,
  setEventDate,
  setEndDate,
  startHour,
  onStartHourChange,
  startTimeOptions,
  duration,
  setDuration,
  availableDurationOptions,
  calSettings,
  holidayByDate,
  selectedDateHoliday,
  selectedDateIsWorking,
  fieldErrors,
}) => {
  // Warn against the hours the grid shades, which are the person's own.
  const { hours: ownHours } = useOwnHours(useActingCaller().id, calSettings);
  const todayIso = useCalendarTodayIso(getTimezoneIana(useCalendarUiStore((s) => s.primaryTimezone)));
  const startNumber = Number(startHour);
  const durationNumber = Number(duration);
  const outsideWorkingHours =
    !isAllDay &&
    Number.isFinite(startNumber) &&
    Number.isFinite(durationNumber) &&
    (startNumber < ownHours.start || startNumber + durationNumber > ownHours.end);
  return (
  <>
      <div className="flex items-center justify-between gap-2">
        <label htmlFor="event-all-day" className="text-xs font-medium text-foreground cursor-pointer">
          All-day event
        </label>
        <Switch
          id="event-all-day"
          checked={isAllDay}
          onCheckedChange={onToggleAllDay}
          aria-label="All-day event"
        />
      </div>

      {isAllDay ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <span className="text-xs font-medium text-foreground block">Start Date</span>
            <DatePicker
              value={eventDate}
              onValueChange={(d) => {
                setEventDate(d);
                if (endDate < d) setEndDate(d);
              }}
              todayIso={todayIso}
              weekStartsOn={calSettings.weekStartsOn}
              workingDays={calSettings.workingDays}
              holidayByDate={holidayByDate}
              aria-label="Start date"
              className="w-full"
            />
            {fieldErrors.startOn && (
              <p className="text-xs text-rose-600 dark:text-rose-400">{fieldErrors.startOn}</p>
            )}
          </div>
          <div className="space-y-1.5">
            <span className="text-xs font-medium text-foreground block">End Date</span>
            <DatePicker
              value={endDate}
              onValueChange={setEndDate}
              todayIso={todayIso}
              weekStartsOn={calSettings.weekStartsOn}
              workingDays={calSettings.workingDays}
              holidayByDate={holidayByDate}
              aria-label="End date"
              className="w-full"
            />
            {fieldErrors.endOn && (
              <p className="text-xs text-rose-600 dark:text-rose-400">{fieldErrors.endOn}</p>
            )}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="space-y-1.5">
            <span className="text-xs font-medium text-foreground block">Date</span>
            <DatePicker
              value={eventDate}
              onValueChange={setEventDate}
              todayIso={todayIso}
              weekStartsOn={calSettings.weekStartsOn}
              workingDays={calSettings.workingDays}
              holidayByDate={holidayByDate}
              aria-label="Event date"
              className="w-full"
            />
          </div>
          <div className="space-y-1.5">
            <span className="text-xs font-medium text-foreground block">Start Time</span>
            <Select
              value={startHour}
              onValueChange={onStartHourChange}
              options={startTimeOptions}
              aria-label="Start time"
              className="w-full"
            />
            {fieldErrors.startLocal && (
              <p className="text-xs text-rose-600 dark:text-rose-400">{fieldErrors.startLocal}</p>
            )}
          </div>
          <div className="space-y-1.5">
            <span className="text-xs font-medium text-foreground block">Duration</span>
            <Select
              value={duration}
              onValueChange={setDuration}
              options={availableDurationOptions}
              aria-label="Event duration"
              className="w-full"
            />
            {fieldErrors.durationMinutes && (
              <p className="text-xs text-rose-600 dark:text-rose-400">
                {fieldErrors.durationMinutes}
              </p>
            )}
          </div>
        </div>
      )}

      {(selectedDateHoliday || !selectedDateIsWorking) && (
        <div
          className={`flex items-center gap-2 rounded-md border px-3 py-2 text-xs ${
            selectedDateHoliday?.kind === 'public'
              ? 'border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300'
              : 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300'
          }`}
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>
            {selectedDateHoliday
              ? `${selectedDateHoliday.kind === 'public' ? 'Public holiday' : 'Company off day'}: ${selectedDateHoliday.name}`
              : 'This date is outside standard company working days.'}
          </span>
        </div>
      )}

      {outsideWorkingHours && (
        <div className="flex items-center gap-2 rounded-md border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>This time is outside your working hours.</span>
        </div>
      )}
  </>
  );
};
