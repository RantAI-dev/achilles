import React from 'react';
import { useOwnHours } from './useOwnHours';
import { Clock } from 'lucide-react';
import { toneClass } from '../../lib/calendarTone';
import { PopoverRow } from './EventPopoverParts';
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

/** The time row of the event form: date, start and length, the all-day switch, and its notices. */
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
  // The event is the caller's, so warn against the caller's hours, also while another person's
  // calendar is on screen.
  const { hours: ownHours } = useOwnHours(calSettings);
  const todayIso = useCalendarTodayIso(getTimezoneIana(useCalendarUiStore((s) => s.primaryTimezone)));
  const startNumber = Number(startHour);
  const durationNumber = Number(duration);
  const outsideWorkingHours =
    !isAllDay &&
    Number.isFinite(startNumber) &&
    Number.isFinite(durationNumber) &&
    (startNumber < ownHours.start || startNumber + durationNumber > ownHours.end);
  const errorLine = (key: string) =>
    fieldErrors[key] ? <p className={`text-xs ${toneClass('red')} text-[var(--ce-text)]`}>{fieldErrors[key]}</p> : null;
  // The day line and the hours line are separate facts: a holiday at 07:00 shows both.
  const notices = [
    selectedDateHoliday
      ? { tone: selectedDateHoliday.kind === 'public' ? 'red' : 'yellow', text: `${selectedDateHoliday.kind === 'public' ? 'Public holiday' : 'Company off day'}: ${selectedDateHoliday.name}` } as const
      : !selectedDateIsWorking
        ? { tone: 'yellow', text: 'This date is outside standard company working days.' } as const
        : null,
    outsideWorkingHours ? { tone: 'yellow', text: 'This time is outside your working hours.' } as const : null,
  ].filter((n) => n !== null);
  const datePicker = (value: string, onValue: (d: string) => void, label: string, first = false) => (
    <DatePicker
      variant="property"
      value={value}
      onValueChange={onValue}
      todayIso={todayIso}
      weekStartsOn={calSettings.weekStartsOn}
      workingDays={calSettings.workingDays}
      holidayByDate={holidayByDate}
      aria-label={label}
      className={first ? '-ml-2 mr-0' : 'mx-0'}
    />
  );
  return (
    <PopoverRow icon={<Clock />}>
      <div className="-my-1 flex flex-wrap items-center gap-x-0.5 tabular-nums">
        {isAllDay ? (
          <>
            {datePicker(eventDate, (d) => {
              setEventDate(d);
              if (endDate < d) setEndDate(d);
            }, 'Start date', true)}
            <span className="text-muted-foreground">–</span>
            {datePicker(endDate, setEndDate, 'End date')}
          </>
        ) : (
          <>
            {datePicker(eventDate, setEventDate, 'Event date', true)}
            <Select variant="property" value={startHour} onValueChange={onStartHourChange} options={startTimeOptions} aria-label="Start time" className="mx-0" />
            <span className="text-muted-foreground">·</span>
            <Select variant="property" value={duration} onValueChange={setDuration} options={availableDurationOptions} aria-label="Event duration" className="mx-0" />
          </>
        )}
        <label className="ml-auto inline-flex cursor-pointer items-center gap-2 text-muted-foreground">
          All day
          <Switch checked={isAllDay} onCheckedChange={onToggleAllDay} aria-label="All-day event" />
        </label>
      </div>
      {errorLine('startOn')}
      {errorLine('endOn')}
      {errorLine('startLocal')}
      {errorLine('durationMinutes')}
      {notices.map((n) => <p key={n.text} className={`text-xs ${toneClass(n.tone)} text-[var(--ce-text)]`}>{n.text}</p>)}
    </PopoverRow>
  );
};
