import React, { useMemo, useState } from 'react';
import { useVersionAtOpen } from '../heldVersion';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CalendarClock, ExternalLink } from 'lucide-react';
import { useAccess } from '../../../../api/AccessProvider';
import { formatMutationError, isApiError, isRefused } from '../../../../api/errors';
import {
  createWorkTimeBlocksClient,
  type NewTimeBlock,
  type TimeBlockView,
} from '../../../../api/clients/work/resources/timeBlocks';
import type { WorkItemDetail } from '../../../../api/clients/work/items';
import { useCalendarQueryClient } from '../../../../api/queries/calendarKeys';
import { useCalendarEvents } from '../../../../api/queries/useCalendar';
import { useFeatureTransport } from '../../../../api/RuntimeProvider';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import { PRIMARY_TIMEZONE_OPTIONS, addDays, getTimezoneIana } from '../../../../lib/schedule';
import { formatDateOnly, todayIsoLocal } from '../items/labels';
import { instantToWallClock, wallClockToInstant } from '../../../../lib/zonedTime';
import { useAchilles } from '../../../../store/AchillesContext';
import { useCalendarUiStore } from '../../../../store/calendarUiStore';
import { useIdempotencyKey, isGuestUser } from '../items/api';
import { useServerNavigation, useWorkQueryClient } from '../navigation';
import { collectWorkPages } from '../pages';

export interface ServerScheduleTimeProps {
  item: WorkItemDetail;
}

const inputClass =
  'mt-1 h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40';

function timeBlockLabel(block: TimeBlockView): string {
  try {
    const wall = instantToWallClock(block.startsAt, block.timeZone);
    return `${wall.slice(0, 10)} · ${wall.slice(11, 16)} · ${block.timeZone}`;
  } catch {
    return `${block.startsAt} · ${block.timeZone}`;
  }
}

export function ServerScheduleTime({ item }: ServerScheduleTimeProps) {
  const app = useAchilles();
  const access = useAccess();
  const transport = useFeatureTransport('tasks');
  const client = useMemo(() => createWorkTimeBlocksClient(transport), [transport]);
  const { scope } = useServerNavigation();
  const queryClient = useWorkQueryClient();
  const calendarClient = useCalendarQueryClient();
  const currentTimeZone = useCalendarUiStore((store) => store.primaryTimezone);
  const keys = useIdempotencyKey();

  const queryKey = useMemo(
    () => ['work', scope, 'time-blocks', item.id] as const,
    [scope, item.id],
  );
  const blocksQuery = useQuery(
    {
      queryKey,
      queryFn: ({ signal }) =>
        collectWorkPages(
          (cursor) => client.listTimeBlocks(item.id, { cursor, signal }),
          signal,
        ),
      retry: false,
    },
    queryClient,
  );
  const blocks = blocksQuery.data ?? [];

  const [open, setOpen] = useState(false);
  const [openedVersion, retakeVersion] = useVersionAtOpen(open, item.version, item.id);
  const [title, setTitle] = useState('');
  const [date, setDate] = useState('');
  const [startTime, setStartTime] = useState('09:00');
  const [duration, setDuration] = useState('30');
  const [zone, setZone] = useState(currentTimeZone);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const zoneIana = getTimezoneIana(zone);
  const durationNumber = Number(duration);
  const durationValid =
    Number.isInteger(durationNumber) && durationNumber >= 15 && durationNumber <= 480;
  const startInstant =
    /^\d{4}-\d{2}-\d{2}$/.test(date) && /^\d{2}:\d{2}$/.test(startTime)
      ? wallClockToInstant(`${date}T${startTime}:00`, zoneIana)
      : null;
  const plannedStartMs = startInstant?.getTime() ?? null;
  const plannedEndMs =
    plannedStartMs !== null && durationValid
      ? plannedStartMs + durationNumber * 60_000
      : null;

  const conflictWindow = useMemo(
    () => ({
      fromAt: new Date(`${addDays(date || todayIsoLocal(), -1)}T00:00:00.000Z`).toISOString(),
      toAt: new Date(`${addDays(date || todayIsoLocal(), 2)}T00:00:00.000Z`).toISOString(),
    }),
    [date],
  );
  const calendarEnabled =
    open &&
    access.canAccess('calendar') &&
    plannedStartMs !== null &&
    plannedEndMs !== null &&
    /^\d{4}-\d{2}-\d{2}$/.test(date);
  const dayEventsQuery = useCalendarEvents(conflictWindow, { enabled: calendarEnabled });
  const conflicts =
    calendarEnabled && plannedStartMs !== null && plannedEndMs !== null
      ? (dayEventsQuery.data ?? []).filter((event) => {
          if (event.cancelledAt) return false;
          const eventStart = Date.parse(event.startAt);
          const eventEnd = Date.parse(event.endAt);
          return eventStart < plannedEndMs && eventEnd > plannedStartMs;
        })
      : [];

  const mutation = useMutation(
    {
      mutationFn: (body: NewTimeBlock) =>
        client.createTimeBlock(item.id, body, { idempotencyKey: keys.keyFor(body) }),
    },
    queryClient,
  );

  const canSchedule =
    item.capabilities.canEdit && !item.isArchived && !isGuestUser(app.currentUser.orgRole);

  const openDialog = () => {
    setTitle(`Focus: ${item.title}`.slice(0, 200));
    setDate(item.dueOn ?? todayIsoLocal());
    setStartTime('09:00');
    setDuration('30');
    setZone(currentTimeZone);
    setError('');
    setNotice('');
    setOpen(true);
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (mutation.isPending) return;
    setError('');
    setNotice('');
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError('Enter a title for the Calendar block.');
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      setError('Choose a valid date.');
      return;
    }
    if (!/^\d{2}:\d{2}$/.test(startTime)) {
      setError('Choose a start time.');
      return;
    }
    if (!durationValid) {
      setError('Duration must be between 15 and 480 minutes.');
      return;
    }
    if (plannedStartMs === null || plannedEndMs === null) {
      setError('This time does not exist in the selected time zone.');
      return;
    }
    const body: NewTimeBlock = {
      expectedVersion: openedVersion,
      startsAt: new Date(plannedStartMs).toISOString(),
      endsAt: new Date(plannedEndMs).toISOString(),
      timeZone: zoneIana,
      title: trimmedTitle,
    };
    try {
      const created = await mutation.mutateAsync(body);
      keys.reset();
      queryClient.setQueryData<TimeBlockView[]>(queryKey, (current) => {
        const rows = current ?? [];
        return rows.some((row) => row.id === created.id) ? rows : [...rows, created];
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['work', scope, 'time-blocks'] }),
        calendarClient.invalidateQueries({ queryKey: ['cal'] }),
      ]);
      setOpen(false);
      setNotice('Saved to Calendar. Work dates did not change.');
    } catch (caught) {
      if (isApiError(caught, 'conflict')) {
        await queryClient.invalidateQueries({ queryKey: ['work'] });
        await retakeVersion();
        setError(
          `${formatMutationError(caught)} Latest work values were loaded; review and try again.`,
        );
      } else {
        setError(formatMutationError(caught));
      }
    }
  };

  const openInCalendar = (block: TimeBlockView) => {
    try {
      const localDate = instantToWallClock(block.startsAt, block.timeZone || zoneIana).slice(0, 10);
      const ui = useCalendarUiStore.getState();
      ui.setSelectedDate(localDate);
      ui.setViewMode('day');
      ui.focusCalendarEvent(block.eventId, null);
    } finally {
      app.navigateToEntity('calendar');
    }
  };

  const refused = blocksQuery.isError && isRefused(blocksQuery.error);

  return (
    <section aria-label="Schedule time" className="mt-5 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[13px] font-semibold text-foreground">Schedule time</h3>
        {canSchedule && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={openDialog}
            className="max-md:h-11"
          >
            <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
            Schedule time
          </Button>
        )}
      </div>
      <p className="text-[11px] text-fg-3">
        Block time to work on this. The due date ({item.dueOn ? formatDateOnly(item.dueOn) : 'not set'}) and
        publish date ({item.publishOn ? formatDateOnly(item.publishOn) : 'not set'}) stay the same. Times
        use {getTimezoneIana(currentTimeZone)}.
      </p>
      {!canSchedule && (
        <p className="text-xs text-fg-3">
          Scheduling time is available to editors of this work item.
        </p>
      )}
      {notice && (
        <p role="status" className="text-xs text-fg-2">
          {notice}
        </p>
      )}
      {blocksQuery.isPending && (
        <p role="status" className="text-[13px] text-fg-3">
          Loading scheduled time…
        </p>
      )}
      {blocksQuery.isError && refused && (
        <p role="status" className="text-[13px] text-fg-3">
          Scheduled time is not available.
        </p>
      )}
      {blocksQuery.isError && !refused && (
        <div className="space-y-2">
          <p
            role="alert"
            className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
          >
            {formatMutationError(blocksQuery.error)}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void blocksQuery.refetch()}
            className="max-md:h-11"
          >
            Retry scheduled time
          </Button>
        </div>
      )}
      {!blocksQuery.isPending && !blocksQuery.isError && blocks.length === 0 && (
        <p className="text-xs text-fg-3">No time scheduled yet.</p>
      )}
      {blocks.length > 0 && (
        <ul className="flex flex-col gap-1.5">
          {blocks.map((block) => (
            <li
              key={block.id}
              className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-background px-2.5 py-2 text-[13px]"
            >
              <CalendarClock className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium text-foreground">{block.title}</span>
                <span className="block text-xs text-fg-3">
                  {timeBlockLabel(block)} · {block.status === 'cancelled' ? 'Cancelled' : 'Private Calendar block'}
                </span>
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => openInCalendar(block)}
                aria-label={`Open ${block.title} in Calendar`}
                className="max-md:h-11"
              >
                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                Open in Calendar
              </Button>
            </li>
          ))}
        </ul>
      )}

      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next && !mutation.isPending) setOpen(false);
        }}
      >
        <DialogContent
          title="Schedule time"
          description="Confirm one private Calendar block for this work item. No one else is invited and Work due or publication dates do not move."
        >
          <form className="space-y-3 p-4" noValidate onSubmit={(event) => void submit(event)}>
            <dl className="grid grid-cols-2 gap-x-3 gap-y-1 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs">
              <dt className="text-fg-3">Due</dt>
              <dd className="text-right font-medium text-foreground">{item.dueOn ? formatDateOnly(item.dueOn) : 'Not set'}</dd>
              <dt className="text-fg-3">Publication</dt>
              <dd className="text-right font-medium text-foreground">{item.publishOn ? formatDateOnly(item.publishOn) : 'Not set'}</dd>
              <dt className="text-fg-3">Time zone</dt>
              <dd className="text-right font-medium text-foreground">
                {zoneIana}, {zone}
              </dd>
            </dl>
            <label className="block text-xs font-medium text-muted-foreground" htmlFor="schedule-title">
              Calendar title
              <input
                id="schedule-title"
                value={title}
                maxLength={200}
                onChange={(event) => setTitle(event.target.value)}
                className={inputClass}
              />
            </label>
            <p className="text-[11px] text-fg-3">
              Only this title is shown on your private Calendar block. Work description and notes are
              never copied.
            </p>
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs font-medium text-muted-foreground" htmlFor="schedule-date">
                Date
                <input
                  id="schedule-date"
                  type="date"
                  value={date}
                  onChange={(event) => setDate(event.target.value)}
                  className={inputClass}
                />
              </label>
              <label className="block text-xs font-medium text-muted-foreground" htmlFor="schedule-start">
                Starts
                <input
                  id="schedule-start"
                  type="time"
                  value={startTime}
                  onChange={(event) => setStartTime(event.target.value)}
                  className={inputClass}
                />
              </label>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs font-medium text-muted-foreground" htmlFor="schedule-duration">
                Duration (minutes)
                <input
                  id="schedule-duration"
                  type="number"
                  min={15}
                  max={480}
                  step={5}
                  value={duration}
                  onChange={(event) => setDuration(event.target.value)}
                  className={inputClass}
                />
              </label>
              <label className="block text-xs font-medium text-muted-foreground" htmlFor="schedule-zone">
                Time zone
                <select
                  id="schedule-zone"
                  value={zone}
                  onChange={(event) => setZone(event.target.value as typeof currentTimeZone)}
                  className={inputClass}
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
                className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-xs text-amber-800 dark:text-amber-200"
              >
                Conflicts with {conflicts.slice(0, 2).map((event) => event.title).join(', ')}
                {conflicts.length > 2 ? ` and ${conflicts.length - 2} more` : ''} in {zone}. You can
                still save; the due and publish dates do not move.
              </p>
            )}
            {error && (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="md"
                onClick={() => setOpen(false)}
                disabled={mutation.isPending}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                variant="default"
                size="md"
                disabled={mutation.isPending}
              >
                {mutation.isPending ? 'Saving…' : 'Confirm and save to Calendar'}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}
