import React from 'react';
import { formatMutationError } from '../../api/errors';
import type { EventAttendeeResponse, PatchEventRequest } from '../../api/clients/calendar';
import { usePatchEvent } from '../../api/queries/useCalendar';
import { Button } from '../../components/ui/button';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { getTimezoneIana } from '../../lib/schedule';
import { useAchilles } from '../../store/AchillesContext';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import type { CalendarViewEvent } from './calendarMappers';
import { formatProposedRange, wallClockOfInstant } from './proposedTime';
import { isSeriesOccurrence, scopeTargetFor } from './recurrenceScope';

const ANSWER_LABEL: Record<string, string> = {
  accepted: 'Accepted',
  tentative: 'Maybe',
  declined: 'Declined',
};

export function answerLabel(rsvp: string): string {
  return ANSWER_LABEL[rsvp] ?? 'Awaiting reply';
}

interface EventAttendeeListProps {
  event: CalendarViewEvent;
  isOrganizer: boolean;
}

/**
 * Every attendee with their answer. An attendee's proposal shows its time in the viewer's zone, and
 * the organizer can move the event to it.
 */
export const EventAttendeeList: React.FC<EventAttendeeListProps> = ({ event: ev, isOrganizer }) => {
  const { getUserById, showToast } = useAchilles();
  const patchMutation = usePatchEvent();
  const viewerZone = getTimezoneIana(useCalendarUiStore((s) => s.primaryTimezone));
  const eventZone = ev.timeZone ?? viewerZone;
  if (ev.attendees.length === 0) return null;

  const moveTo = async (att: EventAttendeeResponse) => {
    if (!att.proposedStartAt || !att.proposedEndAt) return;
    const durationMinutes = Math.round((Date.parse(att.proposedEndAt) - Date.parse(att.proposedStartAt)) / 60_000);
    // An occurrence moves on its own row only, like any other occurrence edit.
    const occurrence = isSeriesOccurrence(ev) ? scopeTargetFor(ev, 'this') : null;
    const body: PatchEventRequest = {
      startLocal: wallClockOfInstant(att.proposedStartAt, eventZone),
      timeZone: eventZone,
      durationMinutes,
      ...(occurrence ? { editScope: occurrence.editScope, ...(occurrence.instanceStart !== null ? { instanceStart: occurrence.instanceStart } : {}) } : {}),
    };
    try {
      await patchMutation.mutateAsync({ id: occurrence ? occurrence.id : ev.id, body });
    } catch (err) {
      showToast('Could not move the event', formatMutationError(err), 'info');
    }
  };

  return (
    <ul className="mt-3 space-y-2" aria-label="Attendees">
      {ev.attendees.map((att) => {
        const u = getUserById(att.userId);
        const hasProposal = Boolean(att.proposedStartAt && att.proposedEndAt);
        return (
          <li key={att.userId} className="flex items-start gap-2">
            <UserAvatar user={u} size="xs" />
            <div className="min-w-0 flex-1">
              <p className="text-xs text-foreground truncate">
                <span className="font-medium">{att.displayName || u.name}</span>
                <span className="text-muted-foreground"> · {answerLabel(att.rsvp)}</span>
              </p>
              {hasProposal && (
                <p className="text-[11px] text-muted-foreground tabular-nums">
                  Proposed {hasProposal && formatProposedRange(att.proposedStartAt ?? '', att.proposedEndAt ?? '', viewerZone)}
                </p>
              )}
            </div>
            {hasProposal && isOrganizer && !ev.isAllDay && (
              <Button type="button" variant="outline" size="sm" disabled={patchMutation.isPending} onClick={() => void moveTo(att)}>
                Use this time
              </Button>
            )}
          </li>
        );
      })}
    </ul>
  );
};
