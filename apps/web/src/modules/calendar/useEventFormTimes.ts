import { useEffect, useMemo, useRef, useState } from 'react';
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
 * and length exactly, so an untouched save sends them back unchanged. A new event opened from
 * a grid slot also opens at that slot's hour exactly, even outside working hours; only the
 * default start (no slot chosen) and the timed fields of an all-day row, which has no stored
 * time, take the working-hours defaults. Settings that arrive late refresh only fields the
 * user has not changed in this opening.
 */
export function useEventFormTimes({ open, editingEvent, prefill, workStartHour, workEndHour }: EventFormTimesArgs) {
  const [startHour, setStartHourState] = useState('10');
  const [duration, setDurationState] = useState('1');
  const openingRef = useRef<string | null>(null);
  const startDirtyRef = useRef(false);
  const durationDirtyRef = useRef(false);
  const startValueRef = useRef('10');
  const durationValueRef = useRef('1');

  const applyStart = (value: string) => {
    startValueRef.current = value;
    setStartHourState(value);
  };
  const applyDuration = (value: string) => {
    durationValueRef.current = value;
    setDurationState(value);
  };
  const onStartHourChange = (value: string) => {
    startDirtyRef.current = true;
    applyStart(value);
  };
  const setDuration = (value: string) => {
    durationDirtyRef.current = true;
    applyDuration(value);
  };

  useEffect(() => {
    if (!open) {
      openingRef.current = null;
      startDirtyRef.current = false;
      durationDirtyRef.current = false;
      return;
    }
    const identity = editingEvent
      ? `edit:${editingEvent.id}:${editingEvent.startAt}`
      : `new:${JSON.stringify(prefill ?? null)}`;
    if (openingRef.current !== identity) {
      openingRef.current = identity;
      startDirtyRef.current = false;
      durationDirtyRef.current = false;
      if (editingEvent && !editingEvent.isAllDay) {
        applyStart(slotValue(editingEvent.startHour));
        applyDuration(slotValue(editingEvent.durationHours));
        return;
      }
      if (editingEvent) {
        const clamped = clampEventSlot(editingEvent.startHour, editingEvent.durationHours, workStartHour, workEndHour);
        applyStart(slotValue(clamped.startHour));
        applyDuration(slotValue(clamped.durationHours));
        return;
      }
      if (typeof prefill?.startHour === 'number') {
        applyStart(slotValue(prefill.startHour));
        applyDuration(slotValue(1));
        return;
      }
      const rawStart = Math.min(Math.max(workStartHour, 10), workEndHour - 1);
      const clamped = clampEventSlot(rawStart, 1, workStartHour, workEndHour);
      applyStart(slotValue(clamped.startHour));
      applyDuration(slotValue(clamped.durationHours));
      return;
    }
    // Same opening, settings changed: refresh only fields the user has not touched.
    if (editingEvent && !editingEvent.isAllDay) return;
    if (!editingEvent && typeof prefill?.startHour === 'number') return;
    const baseStart = editingEvent
      ? editingEvent.startHour
      : Math.min(Math.max(workStartHour, 10), workEndHour - 1);
    const baseDuration = editingEvent ? editingEvent.durationHours : 1;
    const candidate = clampEventSlot(
      startDirtyRef.current ? Number(startValueRef.current) : baseStart,
      durationDirtyRef.current ? Number(durationValueRef.current) : baseDuration,
      workStartHour,
      workEndHour
    );
    if (!startDirtyRef.current) applyStart(slotValue(candidate.startHour));
    if (!durationDirtyRef.current) applyDuration(slotValue(candidate.durationHours));
    // applyStart/applyDuration only touch refs and setState, so they are safe to omit here.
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
    onStartHourChange,
    startTimeOptions,
    durationOptions,
    startHourValue: Number.isFinite(startHourNumber) ? startHourNumber : workStartHour,
    durationHoursValue: Number.isFinite(durationHoursNumber) ? durationHoursNumber : 1,
  };
}
