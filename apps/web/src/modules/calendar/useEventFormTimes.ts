import { useEffect, useMemo, useState } from 'react';
import type { SelectOption } from '../../components/ui/select';
import { clampEventSlot, getDurationOptions, getStartTimeOptions } from '../../lib/schedule';
import type { CreateEventPrefill } from '../../store/calendarUiStore';
import type { CalendarViewEvent } from './calendarMappers';

/** The option value for a fractional hour, rounded to whole minutes so it matches the option list. */
function slotValue(hours: number): string {
  return String(Math.round(hours * 60) / 60);
}

interface EventFormTimesArgs {
  open: boolean;
  editingEvent: CalendarViewEvent | null;
  prefill: CreateEventPrefill | null;
  workStartHour: number;
  workEndHour: number;
}

/**
 * The event form's start and length fields. An existing timed event opens with its stored start
 * and length exactly, so an untouched save sends them back unchanged; only a new event (and the
 * timed fields of an all-day row, which has no stored time) take the working-hours defaults.
 */
export function useEventFormTimes({ open, editingEvent, prefill, workStartHour, workEndHour }: EventFormTimesArgs) {
  const [startHour, setStartHour] = useState('10');
  const [duration, setDuration] = useState('1');

  useEffect(() => {
    if (!open) return;
    if (editingEvent && !editingEvent.isAllDay) {
      setStartHour(slotValue(editingEvent.startHour));
      setDuration(slotValue(editingEvent.durationHours));
      return;
    }
    if (editingEvent) {
      const clamped = clampEventSlot(editingEvent.startHour, editingEvent.durationHours, workStartHour, workEndHour);
      setStartHour(slotValue(clamped.startHour));
      setDuration(slotValue(clamped.durationHours));
      return;
    }
    const rawStart =
      typeof prefill?.startHour === 'number'
        ? prefill.startHour
        : Math.min(Math.max(workStartHour, 10), workEndHour - 1);
    const clamped = clampEventSlot(rawStart, 1, workStartHour, workEndHour);
    setStartHour(slotValue(clamped.startHour));
    setDuration(slotValue(clamped.durationHours));
  }, [open, editingEvent, prefill, workStartHour, workEndHour]);

  const startTimeOptions = useMemo<SelectOption<string>[]>(
    () => getStartTimeOptions(workStartHour, workEndHour, Number(startHour)),
    [workStartHour, workEndHour, startHour]
  );
  const durationOptions = useMemo<SelectOption<string>[]>(
    () => getDurationOptions(Number(duration)),
    [duration]
  );

  const startHourNumber = Number(startHour);
  const durationHoursNumber = Number(duration);
  return {
    startHour,
    duration,
    setDuration,
    onStartHourChange: setStartHour,
    startTimeOptions,
    durationOptions,
    startHourValue: Number.isFinite(startHourNumber) ? startHourNumber : workStartHour,
    durationHoursValue: Number.isFinite(durationHoursNumber) ? durationHoursNumber : 1,
  };
}
