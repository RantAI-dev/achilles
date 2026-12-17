import React, { useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { Building2, CalendarX, Eye, FileText, Lock, MapPin, Pencil, Repeat, Trash2, Video, X } from 'lucide-react';
import type { RoomResponse } from '../../api/clients/calendar';
import { formatMutationError, isRefused } from '../../api/errors';
import { useWorkspaceAsset } from '../../api/queries/useWorkspaceAssets';
import {
  achillesConferenceOf,
  useCalendarEvent,
  useCancelEvent,
  useRemoveEventFromCalendar,
} from '../../api/queries/useCalendar';
import { Button } from '../../components/ui/button';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { formatShortDate, getTimezoneIana } from '../../lib/schedule';
import { useAccess } from '../../api/AccessProvider';
import { useAchilles } from '../../store/AchillesContext';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import { EventAttendeeList } from './EventAttendeeList';
import { EventRsvpBar } from './EventRsvpBar';
import { RecurrenceScopeDialog } from './RecurrenceScopeDialog';
import { summarizeRule } from './recurrenceSummary';
import { cancelScopeQuery, isMovedOccurrence, isSeriesOccurrence, scopeTargetFor, type SeriesScope } from './recurrenceScope';
import { useRecurrenceEnabled } from './useRecurrenceEnabled';
import { useRsvpEnabled } from './useRsvpEnabled';
import { instantToWallClock } from '../../lib/zonedTime';
import {
  formatInstantRange,
  mapEventResponseToView,
  type CalendarBusyBlock,
  type CalendarViewEvent,
} from './calendarMappers';
import { useActingCaller } from '../../store/useActingCaller';
import { useMeetingsList } from '../../api/queries/useMeetings';
import { describeMeeting } from '../meetings/state/meetingPresentation';
import { cancelledByLine, isCancelledEvent } from './cancelledEvent';

interface BusyPopoverBodyProps {
  busy: CalendarBusyBlock;
  viewerTimeZone: string;
}

export const BusyPopoverBody: React.FC<BusyPopoverBodyProps> = ({ busy, viewerTimeZone }) => {
  const endDate = instantToWallClock(busy.endAt, viewerTimeZone).slice(0, 10);
  return (
    <>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <span className="inline-flex items-center gap-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            <Lock className="h-3 w-3" />
            Team Free/Busy
          </span>
          <h3 className="text-sm font-semibold text-foreground mt-0.5 leading-snug">
            Busy · {busy.ownerDisplayName}
          </h3>
        </div>
        <Tooltip content="Close">
          <Popover.Close
            aria-label="Close availability details"
            className="h-8 w-8 shrink-0 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]"
          >
            <X className="h-4 w-4" />
          </Popover.Close>
        </Tooltip>
      </div>
      <p className="mt-1.5 text-xs text-muted-foreground tabular-nums">
        {formatShortDate(busy.date)} · {formatInstantRange(busy.startAt, busy.endAt, viewerTimeZone)}
        {endDate !== busy.date ? ` · ends ${formatShortDate(endDate)}` : ''} (
        {Number(busy.durationHours.toFixed(1))}h)
      </p>
      <p className="mt-2.5 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground leading-relaxed">
        Only availability is shared for this booking. Event title, attendees, and notes remain
        private.
      </p>
    </>
  );
};

interface EventPopoverBodyProps {
  event: CalendarViewEvent;
  roomById: ReadonlyMap<string, RoomResponse>;
  onClose: () => void;
  onEdit: (event: CalendarViewEvent) => void;
}

export const EventPopoverBody: React.FC<EventPopoverBodyProps> = ({
  event: ev,
  roomById,
  onClose,
  onEdit,
}) => {
  const {
    setActiveModule,
    setActiveMeetingId,
    openWorkspaceAsset,
    getUserById,
    showToast,
  } = useAchilles();

  const cancelMutation = useCancelEvent();
  const removeMutation = useRemoveEventFromCalendar();
  const recurrenceOn = useRecurrenceEnabled();
  const rsvpOn = useRsvpEnabled();
  const viewerZone = getTimezoneIana(useCalendarUiStore((s) => s.primaryTimezone));
  const { canAccess } = useAccess();
  const [scopeOpen, setScopeOpen] = useState(false);
  const callerId = useActingCaller().id;
  const isOrganizer = ev.organizerId === callerId;
  const myAttendee = ev.attendees.find((a) => a.userId === callerId);
  const cancelled = isCancelledEvent(ev);
  const canRemove = cancelled && (isOrganizer || myAttendee !== undefined);
  // The organizer answers nothing; an invited attendee answers the event. A cancelled event takes no answer.
  const showAnswer = !cancelled && rsvpOn && !isOrganizer && myAttendee !== undefined;
  const room = ev.roomId ? roomById.get(ev.roomId) : undefined;

  // The event names its meeting; a viewer with the meetings door opens it in the Meetings module.
  const conf = achillesConferenceOf(ev.conference);
  const canJoinMeeting = !cancelled && conf !== null && canAccess('meetings');
  const { data: meetingsList } = useMeetingsList({ enabled: canJoinMeeting });
  const meetingRow = conf ? meetingsList?.find((m) => m.id === conf.meetingId) : undefined;
  const meetingAction = meetingRow ? describeMeeting(meetingRow).eventAction : 'Join Meeting';

  // The agenda doc is read from the server by id: the button appears only after it answers.
  const agendaQuery = useWorkspaceAsset(ev.agendaDocId ?? null, {
    enabled: Boolean(ev.agendaDocId),
  });
  const linkedAgenda =
    agendaQuery.data && !isRefused(agendaQuery.error) ? agendaQuery.data : undefined;
  const canOpenAgenda = Boolean(linkedAgenda);

  const handleCancel = async () => {
    if (recurrenceOn && isSeriesOccurrence(ev)) {
      setScopeOpen(true);
      return;
    }
    try {
      await cancelMutation.mutateAsync({ id: ev.id });
      onClose();
    } catch (err) {
      showToast('Could not cancel event', formatMutationError(err), 'info');
    }
  };

  const handleRemoveFromCalendar = async () => {
    try {
      await removeMutation.mutateAsync(ev.id);
      onClose();
    } catch (err) {
      showToast('Could not remove event from your calendar', formatMutationError(err), 'info');
    }
  };

  const cancelScope = async (scope: SeriesScope) => {
    const target = scopeTargetFor(ev, scope);
    setScopeOpen(false);
    try {
      await cancelMutation.mutateAsync({ id: target.id, scope: cancelScopeQuery(target) });
      onClose();
    } catch (err) {
      showToast('Could not cancel event', formatMutationError(err), 'info');
    }
  };

  return (
    <>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <span className="text-xs font-semibold uppercase tracking-wider text-primary">
            {ev.layer} Calendar
          </span>
          <h3
            className={`text-sm font-semibold text-foreground mt-0.5 leading-snug ${cancelled ? 'line-through decoration-muted-foreground' : ''}`}
          >
            {ev.title}
          </h3>
        </div>
        <Tooltip content="Close">
          <Popover.Close
            aria-label="Close event details"
            className="h-8 w-8 shrink-0 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]"
          >
            <X className="h-4 w-4" />
          </Popover.Close>
        </Tooltip>
      </div>

      <p className="mt-1.5 text-xs text-muted-foreground tabular-nums">
        {ev.isAllDay
          ? `All day · ${formatShortDate(ev.date)}${ev.endDate !== ev.date ? ` – ${formatShortDate(ev.endDate)}` : ''}`
          : `${formatShortDate(ev.date)} · ${formatInstantRange(ev.startAt, ev.endAt, viewerZone)}${ev.endDate !== ev.date ? ` · ends ${formatShortDate(ev.endDate)}` : ''} (${Number(ev.durationHours.toFixed(1))}h)`}
      </p>
      {cancelled && (
        <p className="mt-1 text-xs font-medium text-muted-foreground">{cancelledByLine(ev, viewerZone)}</p>
      )}
      {isSeriesOccurrence(ev) && (
        <p className="mt-1 inline-flex items-center gap-1 text-xs text-muted-foreground">
          <Repeat className="h-3 w-3 shrink-0" aria-hidden />
          <span>
            {ev.rrule
              ? summarizeRule(ev.rrule, ev.date, ev.timeZone ?? 'UTC')
              : isMovedOccurrence(ev)
                ? 'Moved occurrence of a repeating event'
                : 'Occurrence of a repeating event'}
          </span>
        </p>
      )}

      {room && (
        <div className="mt-2 inline-flex items-center gap-1.5 rounded-md border border-amber-500/25 bg-amber-500/10 px-2 py-1 text-xs font-medium text-foreground">
          <Building2 className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
          <span>
            {room.name} · {room.floor}
          </span>
        </div>
      )}

      {ev.location && (!room || !ev.location.startsWith(room.name)) && (
        <p className="mt-1.5 flex items-center gap-1.5 text-xs text-foreground/85">
          <MapPin className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
          <span className="truncate">{ev.location}</span>
        </p>
      )}

      {rsvpOn ? (
        <EventAttendeeList event={ev} isOrganizer={isOrganizer} />
      ) : (
        <div className="mt-3 flex items-center gap-1.5 flex-wrap">
          {ev.attendees.map((att) => {
            const u = getUserById(att.userId);
            return (
              <Tooltip key={att.userId} content={att.displayName || u.name}>
                <span className="inline-flex">
                  <UserAvatar user={u} size="xs" />
                </span>
              </Tooltip>
            );
          })}
          <span className="text-[11px] text-muted-foreground ml-0.5 tabular-nums">
            {ev.attendees.length} {ev.attendees.length === 1 ? 'attendee' : 'attendees'}
          </span>
        </div>
      )}

      {showAnswer && myAttendee && <EventRsvpBar event={ev} answer={myAttendee.rsvp} />}

      {(canJoinMeeting || canOpenAgenda || isOrganizer || canRemove) && (
        <div className="mt-3.5 pt-3 border-t border-border flex items-center gap-2 flex-wrap">
          {canJoinMeeting && conf && (
            <Button
              variant="default"
              size="sm"
              className="flex-1"
              onClick={() => {
                onClose();
                setActiveMeetingId(conf.meetingId);
                setActiveModule('meetings');
              }}
            >
              {meetingAction === 'View Meeting' ? (
                <Eye className="h-3.5 w-3.5" />
              ) : (
                <Video className="h-3.5 w-3.5" />
              )}
              {meetingAction}
            </Button>
          )}
          {canOpenAgenda && linkedAgenda && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                onClose();
                openWorkspaceAsset(linkedAgenda.id);
              }}
            >
              <FileText className="h-3.5 w-3.5" />
              Agenda
            </Button>
          )}
          {isOrganizer && !cancelled && (
            <>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  onClose();
                  onEdit(ev);
                }}
              >
                <Pencil className="h-3.5 w-3.5" />
                Edit
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={cancelMutation.isPending}
                onClick={() => void handleCancel()}
                className="text-rose-600 hover:text-rose-700 dark:text-rose-400"
              >
                <Trash2 className="h-3.5 w-3.5" />
                {cancelMutation.isPending ? 'Cancelling…' : 'Cancel Event'}
              </Button>
            </>
          )}
          {canRemove && (
            <Button
              variant="outline"
              size="sm"
              className="flex-1"
              disabled={removeMutation.isPending}
              onClick={() => void handleRemoveFromCalendar()}
            >
              <CalendarX className="h-3.5 w-3.5" />
              {removeMutation.isPending ? 'Removing…' : 'Remove from my calendar'}
            </Button>
          )}
        </div>
      )}
      <RecurrenceScopeDialog
        open={scopeOpen}
        onOpenChange={setScopeOpen}
        action="cancel"
        allowThis
        busy={cancelMutation.isPending}
        onChoose={(scope) => void cancelScope(scope)}
      />
    </>
  );
};

interface RoomEventPopoverBodyProps {
  eventId: string;
  existingEvent?: CalendarViewEvent;
  viewerTimeZone: string;
  roomById: ReadonlyMap<string, RoomResponse>;
  onClose: () => void;
  onEdit: (event: CalendarViewEvent) => void;
}

/** Loads a room booking's full event via `useCalendarEvent(eventId)` when not already in `events`. */
export const RoomEventPopoverBody: React.FC<RoomEventPopoverBodyProps> = ({
  eventId,
  existingEvent,
  viewerTimeZone,
  roomById,
  onClose,
  onEdit,
}) => {
  const eventQuery = useCalendarEvent(eventId, { enabled: !existingEvent });
  const resolved =
    existingEvent ??
    (eventQuery.data ? mapEventResponseToView(eventQuery.data, viewerTimeZone) : undefined);

  if (!resolved) {
    if (eventQuery.isError) {
      return (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-foreground">Event unavailable</span>
            <Popover.Close
              aria-label="Close event details"
              className="h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent"
            >
              <X className="h-4 w-4" />
            </Popover.Close>
          </div>
          <p className="text-xs text-muted-foreground">{formatMutationError(eventQuery.error)}</p>
        </div>
      );
    }
    return <p className="text-xs text-muted-foreground py-2">Loading event details…</p>;
  }

  return (
    <EventPopoverBody event={resolved} roomById={roomById} onClose={onClose} onEdit={onEdit} />
  );
};
