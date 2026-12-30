import React, { useMemo, useState } from 'react';
import {
  ArrowUpRight,
  CalendarClock,
  CalendarPlus,
  Check,
  Database,
  FileText,
  Link2,
  Lock,
  Mail,
  MessageCircle,
  Unlink,
  Video,
} from 'lucide-react';
import { formatMutationError } from '../../../api/errors';
import { useAccess } from '../../../api/AccessProvider';
import { useCalendarEvents, useCreateEvent } from '../../../api/queries/useCalendar';
import { Button } from '../../../components/ui/button';
import { Dialog, DialogContent } from '../../../components/ui/dialog';
import {
  PRIMARY_TIMEZONE_OPTIONS,
  addDays,
  getTimezoneIana,
} from '../../../lib/schedule';
import { WORKSPACE_TODAY_ISO } from '../../../lib/taskDates';
import { usePhoneBack } from '../../../lib/usePhoneBack';
import { instantToWallClock, wallClockToInstant } from '../../../lib/zonedTime';
import { useAchilles } from '../../../store/AchillesContext';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import type { ItemSurfaceProps } from '../workSurface';
import { resourceRefKey } from './connectedWorkStore';
import { canChangeWorkItem } from './itemRules';
import { useConnectedResources } from './useConnectedResources';
import { useConnectedWork } from './useConnectedWork';
import type { ResourceRef, VisibleResource } from './types';

function resourceIcon(resource: VisibleResource): React.ReactNode {
  if (resource.ref.sourceModule === 'chat') return <MessageCircle className="h-4 w-4" />;
  if (resource.ref.sourceModule === 'meetings') return <Video className="h-4 w-4" />;
  if (resource.ref.sourceModule === 'mail') return <Mail className="h-4 w-4" />;
  if (resource.ref.sourceModule === 'base' || resource.assetKind === 'base') {
    return <Database className="h-4 w-4" />;
  }
  return <FileText className="h-4 w-4" />;
}

function startParts(startLocal: string): { hhmm: string } {
  return { hhmm: startLocal.slice(11, 16) };
}

export const ItemResources: React.FC<ItemSurfaceProps> = (props) => {
  const app = useAchilles();
  const access = useAccess();
  const resources = useConnectedResources();
  const { state, actions } = useConnectedWork();
  const createEvent = useCreateEvent();
  const currentTimeZone = useCalendarUiStore((store) => store.primaryTimezone);
  const setSelectedDate = useCalendarUiStore((store) => store.setSelectedDate);
  const setViewMode = useCalendarUiStore((store) => store.setViewMode);

  const [attachOpen, setAttachOpen] = useState(false);
  const [selectedKey, setSelectedKey] = useState('');
  const [attachError, setAttachError] = useState<string | null>(null);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [scheduleDate, setScheduleDate] = useState(props.item.dueDate || WORKSPACE_TODAY_ISO);
  const [scheduleTime, setScheduleTime] = useState('09:00');
  const [scheduleDuration, setScheduleDuration] = useState('30');
  const [scheduleZone, setScheduleZone] = useState(currentTimeZone);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [scheduling, setScheduling] = useState(false);
  usePhoneBack(attachOpen, () => setAttachOpen(false));
  usePhoneBack(scheduleOpen, () => {
    if (scheduling) return false;
    setScheduleOpen(false);
  });

  const projects = props.projects.length > 0 ? props.projects : app.projects;
  const canEdit = canChangeWorkItem(app.currentUser, props.item, projects, app.teams);
  const source = resources.resolveSource(props.item);
  const sourceKey = source?.ref ? resourceRefKey(source.ref) : null;

  const itemLinks = useMemo(
    () => state.itemLinks.filter((link) => link.itemId === props.item.id),
    [state.itemLinks, props.item.id]
  );

  const visibleLinks = useMemo(() => {
    const seen = new Set<string>();
    const rows: { link: (typeof itemLinks)[number]; resource: VisibleResource }[] = [];
    for (const link of itemLinks) {
      const key = resourceRefKey(link.source);
      if (seen.has(key) || key === sourceKey) continue;
      const resource = resources.resolveRef(link.source);
      // A reference the viewer can no longer read is omitted entirely: no title, count or id.
      if (!resource) continue;
      seen.add(key);
      rows.push({ link, resource });
    }
    return rows;
  }, [itemLinks, resources, sourceKey]);

  const linkedKeys = useMemo(() => {
    const keys = new Set<string>();
    if (sourceKey) keys.add(sourceKey);
    for (const row of visibleLinks) keys.add(resourceRefKey(row.link.source));
    for (const link of itemLinks) keys.add(resourceRefKey(link.source));
    return keys;
  }, [sourceKey, visibleLinks, itemLinks]);

  const attachOptions = useMemo(
    () => resources.resources.filter((resource) => !linkedKeys.has(resourceRefKey(resource.ref))),
    [resources.resources, linkedKeys]
  );

  const followed = state.calendarSubscriptions.some(
    (row) => row.kind === 'item' && row.id === props.item.id
  );
  const timeBlock = state.timeBlocks.find((block) => block.itemId === props.item.id);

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
    [scheduleDate]
  );
  const dayEventsQuery = useCalendarEvents(conflictWindow, {
    enabled: scheduleOpen && access.canAccess('calendar') && Boolean(plannedStart),
  });
  const conflicts =
    scheduleOpen && plannedStart && plannedEnd
      ? (dayEventsQuery.data ?? []).filter(
          (event) =>
            !event.cancelledAt &&
            event.startAt < plannedEnd.toISOString() &&
            event.endAt > plannedStart.toISOString()
        )
      : [];

  const openResource = (ref: ResourceRef) => {
    resources.openResource(ref);
  };

  const openAttach = () => {
    setAttachError(null);
    setSelectedKey(attachOptions[0] ? resourceRefKey(attachOptions[0].ref) : '');
    setAttachOpen(true);
  };

  const submitAttach = () => {
    const chosen = attachOptions.find((option) => resourceRefKey(option.ref) === selectedKey);
    if (!chosen) {
      setAttachError('Choose a resource to link.');
      return;
    }
    const error = actions.addItemLink(props.item.id, chosen.ref);
    if (error) {
      setAttachError(error);
      return;
    }
    setAttachOpen(false);
  };

  const toggleFollow = () => {
    actions.setCalendarSubscription('item', props.item.id, !followed);
  };

  const openSchedule = () => {
    setScheduleDate(props.item.dueDate || WORKSPACE_TODAY_ISO);
    setScheduleTime('09:00');
    setScheduleDuration('30');
    setScheduleZone(currentTimeZone);
    setScheduleError(null);
    setScheduleOpen(true);
  };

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
    const title = `Focus: ${props.item.title}`.slice(0, 200);
    setScheduling(true);
    setScheduleError(null);
    try {
      // A real personal Calendar event; no watchers or attendees are invited by default.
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
      // The event id is stored only after Calendar confirms it (A06: never show success early).
      const error = actions.saveTimeBlock({
        itemId: props.item.id,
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
      setScheduleOpen(false);
    } catch (err) {
      setScheduleError(formatMutationError(err));
    } finally {
      setScheduling(false);
    }
  };

  const openInCalendar = () => {
    if (!timeBlock) return;
    const zone = timeBlock.timeZone;
    setSelectedDate(instantToWallClock(timeBlock.startsAt, zone).slice(0, 10));
    setViewMode('day');
    app.navigateToEntity('calendar');
  };

  const blockTimeLabel = timeBlock
    ? `${instantToWallClock(timeBlock.startsAt, timeBlock.timeZone).slice(0, 10)} · ${
        startParts(instantToWallClock(timeBlock.startsAt, timeBlock.timeZone)).hhmm
      }`
    : '';

  return (
    <section aria-label="Linked resources" className="mt-7">
      <div className="mb-2 flex h-6 items-center justify-between">
        <h3 className="text-[13px] font-semibold text-foreground">Linked resources</h3>
        {canEdit && (
          <button
            type="button"
            onClick={openAttach}
            className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-xs font-medium text-link hover:bg-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11"
          >
            <Link2 className="h-3.5 w-3.5" />
            Attach
          </button>
        )}
      </div>

      <div className="mb-3 flex flex-wrap gap-1.5">
        <button
          type="button"
          onClick={toggleFollow}
          aria-pressed={followed}
          className={`inline-flex h-8 items-center gap-1.5 rounded-md border px-2 text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11 ${
            followed
              ? 'border-primary/40 bg-primary/10 text-primary'
              : 'border-border bg-background text-muted-foreground hover:text-foreground'
          }`}
        >
          {followed ? <Check className="h-3.5 w-3.5" /> : <CalendarPlus className="h-3.5 w-3.5" />}
          {followed ? 'Hide my markers' : 'Show dates in My calendar'}
        </button>
        {canEdit && !timeBlock && (
          <button
            type="button"
            onClick={openSchedule}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-background px-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11"
          >
            <CalendarClock className="h-3.5 w-3.5" />
            Schedule time
          </button>
        )}
      </div>

      {timeBlock && (
        <div className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-primary/25 bg-primary/[0.04] px-2.5 py-2 text-xs">
          <CalendarClock className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium text-foreground">{timeBlock.title}</span>
            <span className="block text-muted-foreground">{blockTimeLabel} · Personal block</span>
          </span>
          <Button
            variant="outline"
            size="sm"
            className="h-8 max-md:h-11"
            onClick={openInCalendar}
          >
            Open in Calendar
          </Button>
        </div>
      )}

      {source?.resource && (
        <div className="mb-1 flex items-center gap-2 rounded-md px-1 py-1">
          <button
            type="button"
            onClick={() => openResource(source.ref)}
            className="group/link flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md text-left text-[13px] text-foreground hover:bg-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11"
          >
            <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
              {resourceIcon(source.resource)}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium underline decoration-border underline-offset-[3px] group-hover/link:decoration-current">
                {source.resource.title}
              </span>
              <span className="block truncate text-[11px] text-muted-foreground">
                Source · {source.resource.moduleLabel} · {source.resource.kindLabel}
              </span>
            </span>
            <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          </button>
        </div>
      )}
      {source && !source.resource && (
        <div className="mb-1 flex items-center gap-2 rounded-md px-1 py-1.5 text-[13px]">
          <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
            <Lock className="h-3.5 w-3.5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block font-medium text-foreground">Restricted source</span>
            <span className="block text-[11px] text-muted-foreground">
              You do not have access to the original source.
            </span>
          </span>
        </div>
      )}

      {visibleLinks.map(({ link, resource }) => (
        <div key={link.id} className="flex items-center gap-2 rounded-md px-1 py-1">
          <button
            type="button"
            onClick={() => openResource(link.source)}
            className="group/link flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md text-left text-[13px] text-foreground hover:bg-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11"
          >
            <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
              {resourceIcon(resource)}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium underline decoration-border underline-offset-[3px] group-hover/link:decoration-current">
                {resource.title}
              </span>
              <span className="block truncate text-[11px] text-muted-foreground">
                {resource.moduleLabel} · {resource.kindLabel}
              </span>
            </span>
            <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          </button>
          {canEdit && link.relation !== 'origin' && (
            <button
              type="button"
              onClick={() => actions.removeItemLink(link.id)}
              aria-label={`Unlink ${resource.title}`}
              title="Unlink reference (keeps both the item and the resource)"
              className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11 max-md:w-11"
            >
              <Unlink className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      ))}

      {!source && visibleLinks.length === 0 && (
        <p className="text-xs text-muted-foreground">
          Link a message, meeting or document to keep the source nearby.
        </p>
      )}

      <Dialog
        open={attachOpen}
        onOpenChange={(open) => {
          if (!open) setAttachOpen(false);
        }}
      >
        <DialogContent
          title={`Attach to ${props.item.key ?? props.item.title}`}
          description="The original resource keeps its own permissions; linking does not grant access to either side."
        >
          <div className="space-y-3 p-4">
            {attachOptions.length === 0 ? (
              <p className="text-sm text-muted-foreground">All available resources are linked.</p>
            ) : (
              <fieldset className="max-h-72 space-y-1 overflow-y-auto">
                <legend className="sr-only">Available resources</legend>
                {attachOptions.map((option) => {
                  const key = resourceRefKey(option.ref);
                  return (
                    <label
                      key={key}
                      className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md px-2 py-2 text-sm hover:bg-accent"
                    >
                      <input
                        type="radio"
                        name="attach-resource"
                        value={key}
                        checked={selectedKey === key}
                        onChange={() => setSelectedKey(key)}
                        className="mt-0.5 accent-primary"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium text-foreground">
                          {option.title}
                        </span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {option.subtitle}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </fieldset>
            )}
            {attachError && (
              <p role="alert" className="text-xs text-destructive">
                {attachError}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="md" onClick={() => setAttachOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="default"
                size="md"
                disabled={attachOptions.length === 0}
                onClick={submitAttach}
              >
                Attach resource
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={scheduleOpen}
        onOpenChange={(open) => {
          if (!open && !scheduling) setScheduleOpen(false);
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
                className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-xs text-amber-800 dark:text-amber-200"
              >
                Conflicts with {conflicts.slice(0, 2).map((event) => event.title).join(', ')}
                {conflicts.length > 2 ? ` and ${conflicts.length - 2} more` : ''} in{' '}
                {scheduleZone}. You can still save; the due and publish dates do not move.
              </p>
            )}
            {scheduleError && (
              <p role="alert" className="text-xs text-destructive">
                {scheduleError}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="md" onClick={() => setScheduleOpen(false)} disabled={scheduling}>
                Cancel
              </Button>
              <Button variant="default" size="md" type="submit" disabled={scheduling}>
                {scheduling ? 'Scheduling…' : 'Save to Calendar'}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
};
