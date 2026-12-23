import React from 'react';
import { formatMutationError } from '../../api/errors';
import type { EventAttendeeResponse, PatchEventRequest } from '../../api/clients/calendar';
import { usePatchEvent } from '../../api/queries/useCalendar';
import { Button } from '../../components/ui/button';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { toneClass } from '../../lib/calendarTone';
import { getTimezoneIana } from '../../lib/schedule';
import { useAchilles } from '../../store/AchillesContext';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import type { CalendarViewEvent } from './calendarMappers';
import { formatProposedRange, wallClockOfInstant } from './proposedTime';
import { isSeriesOccurrence, scopeTargetFor } from './recurrenceScope';
import { useActingCaller } from '../../store/useActingCaller';

const ANSWER_LABEL: Record<string, string> = {
  accepted: 'Accepted',
  tentative: 'Maybe',
  declined: 'Declined',
};

export function answerLabel(rsvp: string): string {
  return ANSWER_LABEL[rsvp] ?? 'Awaiting reply';
}

const ANSWER_DOT: Record<string, string> = {
  accepted: `${toneClass('green')} bg-[var(--ce-bar)]`,
  tentative: `${toneClass('yellow')} bg-[var(--ce-bar)]`,
  declined: `${toneClass('red')} bg-[var(--ce-bar)]`,
};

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
  const callerId = useActingCaller().id;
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
    <ul className="pt-1.5 space-y-0.5" aria-label="Attendees">
      {ev.attendees.map((att) => {
        const u = getUserById(att.userId);
        const hasProposal = Boolean(att.proposedStartAt && att.proposedEndAt);
        return (
          <li key={att.userId} className="flex items-start gap-2.5 py-1">
            <UserAvatar user={u} size="xs" />
            <div className="min-w-0 flex-1">
              <p className="flex items-center gap-2 text-[13px] leading-5 text-foreground">
                <span className="truncate">{att.displayName || u.name}</span>
                {/* The separator keeps the name and answer one phrase for screen readers. */}
                <span className="sr-only"> · </span>
                <span className="order-2 ml-auto inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                  {ANSWER_DOT[att.rsvp] && <span aria-hidden className={`h-1.5 w-1.5 rounded-full ${ANSWER_DOT[att.rsvp]}`} />}
                  {answerLabel(att.rsvp)}
                </span>
                {/* Last in the text, so the name and answer read together; drawn beside the name. */}
                {att.userId === callerId && <span className="order-1 shrink-0 text-xs text-muted-foreground">(you)</span>}
              </p>
              {hasProposal && (
                <p className="text-xs text-muted-foreground tabular-nums">
                  Proposed {formatProposedRange(att.proposedStartAt ?? '', att.proposedEndAt ?? '', viewerZone)}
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
