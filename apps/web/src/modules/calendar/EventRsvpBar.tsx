import React, { useState } from 'react';
import { CalendarClock, Check } from 'lucide-react';
import type { RsvpAnswer } from '../../api/clients/calendar';
import { formatMutationError } from '../../api/errors';
import { useProposeEventTime, useRsvpEvent } from '../../api/queries/useCalendar';
import { Button } from '../../components/ui/button';
import { useAchilles } from '../../store/AchillesContext';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import { getTimezoneIana } from '../../lib/schedule';
import { instantToWallClock } from '../../lib/zonedTime';
import type { CalendarViewEvent } from './calendarMappers';
import { ProposeTimeForm } from './ProposeTimeForm';
import { RecurrenceScopeDialog } from './RecurrenceScopeDialog';
import { isSeriesOccurrence, scopeTargetFor, type SeriesScope } from './recurrenceScope';

const ANSWERS: { rsvp: RsvpAnswer; label: string }[] = [
  { rsvp: 'accepted', label: 'Accept' },
  { rsvp: 'tentative', label: 'Maybe' },
  { rsvp: 'declined', label: 'Decline' },
];

type Pending = { kind: 'answer'; rsvp: RsvpAnswer } | { kind: 'propose'; startAt: string; endAt: string };

interface EventRsvpBarProps {
  event: CalendarViewEvent;
  /** The invited caller's own answer, as the server stores it. */
  answer: string;
}

/**
 * "Going?" for an invited attendee who is not the organizer. On a series occurrence an answer or a
 * proposal first asks "This event" or "All events"; on a single event it posts at once.
 */
export const EventRsvpBar: React.FC<EventRsvpBarProps> = ({ event: ev, answer }) => {
  const { showToast } = useAchilles();
  const rsvpMutation = useRsvpEvent();
  const proposeMutation = useProposeEventTime();
  const timeZone = getTimezoneIana(useCalendarUiStore((s) => s.primaryTimezone));
  const [proposing, setProposing] = useState(false);
  const [proposeError, setProposeError] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [scopeOpen, setScopeOpen] = useState(false);
  const occurrence = isSeriesOccurrence(ev);

  const send = async (action: Pending, scope: SeriesScope | null) => {
    const target = occurrence && scope ? scopeTargetFor(ev, scope) : { id: ev.id, instanceStart: null };
    const instance = target.instanceStart !== null ? { instanceStart: target.instanceStart } : {};
    if (action.kind === 'answer') {
      try {
        await rsvpMutation.mutateAsync({ id: target.id, body: { rsvp: action.rsvp, ...instance } });
      } catch (err) {
        showToast('Could not save your answer', formatMutationError(err), 'info');
      }
      return;
    }
    try {
      await proposeMutation.mutateAsync({
        id: target.id,
        body: { startAt: action.startAt, endAt: action.endAt, ...instance },
      });
      setProposing(false);
      setProposeError(null);
      showToast('Proposal sent', `${ev.title}: the organizer can use the new time.`, 'success');
    } catch (err) {
      setProposeError(formatMutationError(err));
    }
  };

  const askScope = (action: Pending) => {
    if (!occurrence) {
      void send(action, null);
      return;
    }
    setPending(action);
    setScopeOpen(true);
  };

  const chooseScope = (scope: SeriesScope) => {
    setScopeOpen(false);
    if (pending) void send(pending, scope);
  };

  const busy = rsvpMutation.isPending || proposeMutation.isPending;
  const startWall = ev.isAllDay ? null : instantToWallClock(ev.startAt, timeZone);
  const endWall = ev.isAllDay ? null : instantToWallClock(ev.endAt, timeZone);

  return (
    <div className="mt-3.5 pt-3 border-t border-border space-y-2.5">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <span className="text-xs font-medium text-foreground">Going?</span>
        <div className="flex items-center gap-1.5" role="group" aria-label="Your answer">
          {ANSWERS.map((a) => (
            <Button
              key={a.rsvp}
              type="button"
              variant={answer === a.rsvp ? 'default' : 'outline'}
              size="sm"
              aria-pressed={answer === a.rsvp}
              disabled={busy}
              onClick={() => askScope({ kind: 'answer', rsvp: a.rsvp })}
            >
              {answer === a.rsvp && <Check className="h-3.5 w-3.5" />}
              {a.label}
            </Button>
          ))}
        </div>
      </div>
      {!ev.isAllDay && !proposing && (
        <Button type="button" variant="ghost" size="sm" onClick={() => setProposing(true)}>
          <CalendarClock className="h-3.5 w-3.5" />
          Propose new time
        </Button>
      )}
      {proposing && startWall && endWall && (
        <ProposeTimeForm
          startDate={startWall.slice(0, 10)}
          startHm={startWall.slice(11, 16)}
          endHm={endWall.slice(11, 16)}
          timeZone={timeZone}
          busy={busy}
          error={proposeError}
          onCancel={() => {
            setProposing(false);
            setProposeError(null);
          }}
          onSubmit={(range) => askScope({ kind: 'propose', ...range })}
        />
      )}
      <RecurrenceScopeDialog
        open={scopeOpen}
        onOpenChange={setScopeOpen}
        action="edit"
        title="Respond to recurring event"
        allowThis
        allowFollowing={false}
        busy={busy}
        onChoose={chooseScope}
      />
    </div>
  );
};
