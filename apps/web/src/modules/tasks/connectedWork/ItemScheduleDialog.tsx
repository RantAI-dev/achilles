import React, { useEffect, useMemo, useState } from 'react';
import { formatMutationError } from '../../../api/errors';
import { useAccess } from '../../../api/AccessProvider';
import { useCalendarEvents, useCreateEvent } from '../../../api/queries/useCalendar';
import { Button } from '../../../components/ui/button';
import { Dialog, DialogContent } from '../../../components/ui/dialog';
import { PRIMARY_TIMEZONE_OPTIONS, addDays, getTimezoneIana } from '../../../lib/schedule';
import { WORKSPACE_TODAY_ISO } from '../../../lib/taskDates';
import { usePhoneBack } from '../../../lib/usePhoneBack';
import { wallClockToInstant } from '../../../lib/zonedTime';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import type { TaskItem } from '../../../types/achilles';
import type { ConnectedWorkActions } from './useConnectedWork';

export interface ItemScheduleDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  item: TaskItem;
  saveTimeBlock: ConnectedWorkActions['saveTimeBlock'];
}

export const ItemScheduleDialog: React.FC<ItemScheduleDialogProps> = ({
  open,
  onOpenChange,
  item,
  saveTimeBlock,
}) => {
  const access = useAccess();
  const createEvent = useCreateEvent();
  const currentTimeZone = useCalendarUiStore((store) => store.primaryTimezone);

  const [scheduleDate, setScheduleDate] = useState(item.dueDate || WORKSPACE_TODAY_ISO);
  const [scheduleTime, setScheduleTime] = useState('09:00');
  const [scheduleDuration, setScheduleDuration] = useState('30');
  const [scheduleZone, setScheduleZone] = useState(currentTimeZone);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [scheduling, setScheduling] = useState(false);
  usePhoneBack(open, () => {
    if (scheduling) return false;
    onOpenChange(false);
  });

  useEffect(() => {
    if (!open) return;
    setScheduleDate(item.dueDate || WORKSPACE_TODAY_ISO);
    setScheduleTime('09:00');
    setScheduleDuration('30');
    setScheduleZone(currentTimeZone);
    setScheduleError(null);
  }, [open, item.dueDate, currentTimeZone]);

  const scheduleIana = getTimezoneIana(scheduleZone);
  const scheduleValid =
    /^\d{4}-\d{2}-\d{2}$/.test(scheduleDate) && /^\d{2}:\d{2}$/.test(scheduleTime);
  const plannedStart = scheduleValid
    ? wallClockToInstant(`${scheduleDate}T${scheduleTime}:00`, scheduleIana)
    : null;
  const plannedDuration = Number.parseInt(scheduleDuration, 10);
  const plannedEnd =
    plannedStart && Number.isFinite(plannedDuration)
      ? new Date(plannedStart.getTime() + Math.max(0, plannedDuration) * 60_000)
      : null;

  const conflictWindow = useMemo(
    () => ({
      fromAt: new Date(`${addDays(scheduleDate, -1)}T00:00:00.000Z`).toISOString(),
      toAt: new Date(`${addDays(scheduleDate, 2)}T00:00:00.000Z`).toISOString(),
    }),
    [scheduleDate],
  );
  const dayEventsQuery = useCalendarEvents(conflictWindow, {
    enabled: open && access.canAccess('calendar') && Boolean(plannedStart),
  });
  const conflicts =
    open && plannedStart && plannedEnd
      ? (dayEventsQuery.data ?? []).filter(
          (event) =>
            !event.cancelledAt &&
            event.startAt < plannedEnd.toISOString() &&
            event.endAt > plannedStart.toISOString(),
        )
      : [];

  const submitSchedule = async (event: React.FormEvent) => {
    event.preventDefault();
    const duration = Number.parseInt(scheduleDuration, 10);
    if (!scheduleDate || !/^\d{4}-\d{2}-\d{2}$/.test(scheduleDate)) {
      setScheduleError('Choose a valid date.');
      return;
    }
    if (!/^\d{2}:\d{2}$/.test(scheduleTime)) {
      setScheduleError('Choose a start time.');
      return;
    }
    if (!Number.isFinite(duration) || duration < 15 || duration > 480) {
      setScheduleError('Duration must be between 15 and 480 minutes.');
      return;
    }
    const iana = getTimezoneIana(scheduleZone);
    const startLocal = `${scheduleDate}T${scheduleTime}:00`;
    const startsAt = wallClockToInstant(startLocal, iana);
    if (!startsAt) {
      setScheduleError('This time does not exist in the selected time zone.');
      return;
    }
    const title = `Focus: ${item.title}`.slice(0, 200);
    setScheduling(true);
    setScheduleError(null);
    try {
      const created = await createEvent.mutateAsync({
        title,
        layer: 'personal',
        color: 'emerald',
        isAllDay: false,
        startLocal,
        timeZone: iana,
        durationMinutes: duration,
        attendeeIds: [],
      });
      const error = saveTimeBlock({
        itemId: item.id,
        eventId: created.id,
        startsAt: startsAt.toISOString(),
        endsAt: new Date(startsAt.getTime() + duration * 60_000).toISOString(),
        timeZone: iana,
        title,
      });
      if (error) {
        setScheduleError(error);
        return;
      }
      onOpenChange(false);
    } catch (err) {
      setScheduleError(formatMutationError(err));
    } finally {
      setScheduling(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !scheduling) onOpenChange(false);
      }}
    >
      <DialogContent
        title="Schedule time"
        description="Creates one personal Calendar block for this item. Due and publication dates do not move, and no one is invited."
      >
        <form className="space-y-3 p-4" onSubmit={(event) => void submitSchedule(event)}>
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-xs font-medium text-muted-foreground">
              Date
              <input
                type="date"
                value={scheduleDate}
                onChange={(event) => setScheduleDate(event.target.value)}
                aria-label="Date"
                className="mt-1 h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              />
            </label>
            <label className="block text-xs font-medium text-muted-foreground">
              Starts
              <input
                type="time"
                value={scheduleTime}
                onChange={(event) => setScheduleTime(event.target.value)}
                aria-label="Starts"
                className="mt-1 h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              />
            </label>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-xs font-medium text-muted-foreground">
              Duration (minutes)
              <input
                type="number"
                min={15}
                max={480}
                step={5}
                value={scheduleDuration}
                onChange={(event) => setScheduleDuration(event.target.value)}
                aria-label="Duration (minutes)"
                className="mt-1 h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              />
            </label>
            <label className="block text-xs font-medium text-muted-foreground">
              Time zone
              <select
                value={scheduleZone}
                onChange={(event) => setScheduleZone(event.target.value as typeof scheduleZone)}
                aria-label="Time zone"
                className="mt-1 h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                {PRIMARY_TIMEZONE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {conflicts.length > 0 && (
            <p
              role="status"
              className="cal-tone-orange rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
            >
              Conflicts with {conflicts.slice(0, 2).map((event) => event.title).join(', ')}
              {conflicts.length > 2 ? ` and ${conflicts.length - 2} more` : ''} in {scheduleZone}.
              You can still save; the due and publish dates do not move.
            </p>
          )}
          {scheduleError && (
            <p role="alert" className="text-xs text-destructive">
              {scheduleError}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button
              variant="outline"
              size="md"
              onClick={() => onOpenChange(false)}
              disabled={scheduling}
            >
              Cancel
            </Button>
            <Button variant="default" size="md" type="submit" disabled={scheduling}>
              {scheduling ? 'Scheduling…' : 'Save to Calendar'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
