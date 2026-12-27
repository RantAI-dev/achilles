import React from 'react';
import { Bell } from 'lucide-react';
import { PopoverRow } from './EventPopoverParts';
import { Select, type SelectOption } from '../../components/ui/select';
import type { CalendarViewEvent } from './calendarMappers';

export const DEFAULT_REMINDER = '10';
const NONE = 'none';

const BASE_OPTIONS: SelectOption<string>[] = [
  { value: NONE, label: 'No reminder' },
  { value: '0', label: 'At start of event' },
  { value: '5', label: '5 minutes before' },
  { value: '10', label: '10 minutes before' },
  { value: '15', label: '15 minutes before' },
  { value: '30', label: '30 minutes before' },
  { value: '60', label: '1 hour before' },
  { value: '1440', label: '1 day before' },
];

/** The select's value for a stored `reminderMinutes`: null is "None". */
export function reminderValueOf(stored: number | null): string {
  return stored === null ? NONE : String(stored);
}

/**
 * What a save sends for the reminder: undefined when the field is not sent (an unchanged value on an
 * edit), otherwise the minutes or null for None.
 */
export function reminderPatch(value: string, editing: CalendarViewEvent | null): number | null | undefined {
  const minutes = value === NONE ? null : Number(value);
  if (editing === null) return minutes;
  return minutes === (editing.reminderMinutes ?? null) ? undefined : minutes;
}

interface EventFormReminderProps {
  value: string;
  onChange: (value: string) => void;
}

export const EventFormReminder: React.FC<EventFormReminderProps> = ({ value, onChange }) => {
  // A value the list does not name (set through the API) keeps its own option, so it still shows.
  const extra: SelectOption<string>[] =
    BASE_OPTIONS.some((o) => o.value === value) ? [] : [{ value, label: `${value} minutes before` }];
  return (
    <PopoverRow icon={<Bell />}>
      <div className="-my-1">
        <Select variant="property" value={value} onValueChange={onChange} options={[...BASE_OPTIONS, ...extra]} aria-label="Reminder" className="-ml-2 mr-0" />
      </div>
    </PopoverRow>
  );
};
