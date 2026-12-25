import React, { useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { AlignLeft, Building2, CalendarX, Eye, FileText, Lock, MapPin, Pencil, Repeat, Trash2, Video, X } from 'lucide-react';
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
import { formatShortDate, getTimezoneIana } from '../../lib/schedule';
import { useAccess } from '../../api/AccessProvider';
import { useAchilles } from '../../store/AchillesContext';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import { COLOR_BAR, toneClass } from '../../lib/calendarTone';
import { eventCalendarLabel } from './calendarLayers';
import { EventPeopleRow, PopoverIconButton, PopoverRow } from './EventPopoverParts';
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
    currentUser,
    teams,
    setActiveModule,
    setActiveMeetingId,
    openWorkspaceAsset,
    showToast,
  } = useAchilles();

  const cancelMutation = useCancelEvent();
  const removeMutation = useRemoveEventFromCalendar();
  const recurrenceOn = useRecurrenceEnabled();
  const rsvpOn = useRsvpEnabled();
  const viewerZone = getTimezoneIana(useCalendarUiStore((s) => s.primaryTimezone));
  const { canAccess } = useAccess();
  const [scopeOpen, setScopeOpen] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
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

  const people = ev.attendees.length > 1 || (ev.attendees.length === 1 && ev.attendees[0].userId !== callerId);
  const repeat = isSeriesOccurrence(ev)
    ? ev.rrule
      ? summarizeRule(ev.rrule, ev.date, ev.timeZone ?? 'UTC')
      : isMovedOccurrence(ev)
        ? 'Moved occurrence of a repeating event'
        : 'Occurrence of a repeating event'
    : null;

  return (
    <>
      <div className="-mr-2 -mt-2 flex items-center gap-0.5">
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-muted-foreground">
          <span aria-hidden className={`h-2.5 w-2.5 shrink-0 rounded-[3px] ${COLOR_BAR[ev.color]}`} />
          <span className="truncate">{eventCalendarLabel(ev, currentUser, teams)}</span>
        </span>
        {/* First in the DOM, so the popover opens with focus on Close, not on Edit and its tooltip. */}
        <Tooltip content="Close">
          <Popover.Close
            aria-label="Close event details"
            className="order-last h-7 w-7 shrink-0 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.94]"
          >
            <X className="h-4 w-4" />
          </Popover.Close>
        </Tooltip>
        {isOrganizer && !cancelled && (
          <>
            <PopoverIconButton
              label="Edit"
              onClick={() => {
                onClose();
                onEdit(ev);
              }}
            >
              <Pencil className="h-4 w-4" />
            </PopoverIconButton>
            {(confirmCancel || cancelMutation.isPending) && (
              // Safari moves focus off a pressed button, and that blur would remove the pill before its click.
              <button type="button" autoFocus disabled={cancelMutation.isPending} onMouseDown={(e) => e.preventDefault()} onBlur={() => setConfirmCancel(false)} onClick={() => void handleCancel()} className={`h-7 shrink-0 rounded-full px-2.5 text-xs font-medium ${toneClass('red')} bg-[var(--ce-bg)] text-[var(--ce-text)] cursor-pointer transition-transform duration-150 active:scale-[0.96] disabled:opacity-60`}>
                {cancelMutation.isPending ? 'Cancelling…' : 'Confirm cancel'}
              </button>
            )}
            <PopoverIconButton
              label="Cancel Event"
              danger
              hidden={confirmCancel || cancelMutation.isPending}
              onClick={() => (recurrenceOn && isSeriesOccurrence(ev) ? void handleCancel() : setConfirmCancel(true))}
            >
              <Trash2 className="h-4 w-4" />
            </PopoverIconButton>
          </>
        )}
      </div>

      <h3
        className={`mt-1 break-words text-lg font-semibold leading-snug tracking-[-0.01em] ${cancelled ? 'text-muted-foreground line-through decoration-muted-foreground' : 'text-foreground'}`}
      >
        {ev.title}
      </h3>
      <p className="text-[13px] text-muted-foreground tabular-nums">
        {ev.isAllDay
          ? `All day · ${formatShortDate(ev.date)}${ev.endDate !== ev.date ? ` – ${formatShortDate(ev.endDate)}` : ''}`
          : `${formatShortDate(ev.date)} · ${formatInstantRange(ev.startAt, ev.endAt, viewerZone)}${ev.endDate !== ev.date ? ` · ends ${formatShortDate(ev.endDate)}` : ''}`}
      </p>
      {repeat && (
        <p className="flex items-center gap-1 text-[13px] text-muted-foreground">
          <Repeat className="h-3 w-3 shrink-0" aria-hidden />
          <span>{repeat}</span>
        </p>
      )}
      {cancelled && (
        <p className={`mt-2 inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium ${toneClass('red')} bg-[var(--ce-bg)] text-[var(--ce-text)]`}>
          {cancelledByLine(ev, viewerZone)}
        </p>
      )}

      {(canJoinMeeting || canOpenAgenda) && (
        <div className="mt-3 flex items-center gap-1.5">
          {canJoinMeeting && conf && (
            <Button
              variant="default"
              size="sm"
              className="rounded-full px-3.5"
              onClick={() => {
                onClose();
                setActiveMeetingId(conf.meetingId);
                setActiveModule('meetings');
              }}
            >
              {meetingAction === 'View Meeting' ? <Eye className="h-3.5 w-3.5" /> : <Video className="h-3.5 w-3.5" />}
              {meetingAction}
            </Button>
          )}
          {canOpenAgenda && linkedAgenda && (
            <Button
              variant="secondary"
              size="sm"
              className="rounded-full px-3.5"
              onClick={() => {
                onClose();
                openWorkspaceAsset(linkedAgenda.id);
              }}
            >
              <FileText className="h-3.5 w-3.5" />
              Agenda
            </Button>
          )}
        </div>
      )}

      <div className="mt-2">
        {room && (
          <PopoverRow icon={<Building2 />}>
            {room.name}
            <p className="text-xs text-muted-foreground">
              {room.floor} · {room.capacity} {room.capacity === 1 ? 'seat' : 'seats'}
            </p>
          </PopoverRow>
        )}
        {ev.location && (!room || !ev.location.startsWith(room.name)) && (
          <PopoverRow icon={<MapPin />}>
            <span className="block truncate">{ev.location}</span>
          </PopoverRow>
        )}
        {people && <EventPeopleRow event={ev} isOrganizer={isOrganizer} withAnswers={rsvpOn} />}
        {ev.description.trim() && (
          <PopoverRow icon={<AlignLeft />}>
            <p className="line-clamp-3 whitespace-pre-line break-words">{ev.description}</p>
          </PopoverRow>
        )}
      </div>

      {showAnswer && myAttendee && <EventRsvpBar event={ev} answer={myAttendee.rsvp} />}
      {canRemove && (
        <div className="-mx-4 -mb-4 mt-3 flex justify-end border-t border-border px-2 py-2">
          <Button
            variant="secondary"
            size="sm"
            className="rounded-full px-3.5"
            disabled={removeMutation.isPending}
            onClick={() => void handleRemoveFromCalendar()}
          >
            <CalendarX className="h-3.5 w-3.5" />
            {removeMutation.isPending ? 'Removing…' : 'Remove from my calendar'}
          </Button>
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
