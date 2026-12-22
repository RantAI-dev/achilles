import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Calendar as CalendarIcon, Check, Video } from 'lucide-react';
import type { CreateEventRequest } from '../../api/clients/calendar';
import { achillesConferenceOf, useAddEventConference, useCreateEvent, useOrgCalendarSettings } from '../../api/queries/useCalendar';
import { useCreateMeeting, usePatchMeeting } from '../../api/queries/useMeetings';
import { useAccess } from '../../api/AccessProvider';
import { formatUserFacingError, GENERIC_ERROR_TEXT, isApiError } from '../../api/errors';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { SegmentedControl } from '../../components/ui/SegmentedControl';
import { Switch } from '../../components/ui/switch';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { getStartTimeOptions, getTimezoneIana } from '../../lib/schedule';
import { useAchilles } from '../../store/AchillesContext';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import { calendarNowInZone } from '../calendar/calendarNow';
import { useCalendarTodayIso } from '../calendar/useCalendarTodayIso';
import { NewMeetingCalendarFields, resolveStartHour } from './NewMeetingCalendarFields';
import { useFormIdempotencyKey } from '../../lib/useFormIdempotencyKey';
import { isMeetingsUnavailable, MEETINGS_UNAVAILABLE_TOAST } from './meetingsUnavailable';
import { setActiveMeetingId } from './state/meetingsNav';

interface NewMeetingDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export const NewMeetingDialog: React.FC<NewMeetingDialogProps> = ({ open, onOpenChange }) => {
  const { currentUser, users, showToast } = useAchilles();
  const createMeeting = useCreateMeeting();
  const patchMeeting = usePatchMeeting();
  const createEvent = useCreateEvent();
  const addConference = useAddEventConference();
  const { route } = useAccess();
  const calendarSelectedDate = useCalendarUiStore((s) => s.selectedDate);
  const primaryIanaTz = getTimezoneIana(useCalendarUiStore((s) => s.primaryTimezone));
  const { workStartHour, workEndHour } = useOrgCalendarSettings();

  const zoneToday = useCalendarTodayIso(primaryIanaTz);

  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<'instant' | 'scheduled'>('instant');
  const [participantIds, setParticipantIds] = useState<string[]>([]);
  const [isLobbyEnabled, setIsLobbyEnabled] = useState(false);
  const [meetingDate, setMeetingDate] = useState<string>(zoneToday);
  const [startHour, setStartHour] = useState<string>('15');
  const [addToCalendar, setAddToCalendar] = useState(false);
  // Held until the whole submit flow ends (event, then conference), so a second click while the
  // event POST runs cannot start a second flow.
  const [submitting, setSubmitting] = useState(false);
  const createKey = useFormIdempotencyKey(open, primaryIanaTz);
  // The instant day this attempt books, snapshotted on first submit: a midnight roll between a
  // lost reply and its retry must not move `startLocal`, or the retry conflicts instead of replaying.
  const attemptDayRef = useRef<string | null>(null);
  // The meeting an unlinked submit already created, held for this opening only: when the calendar
  // event's reply is lost, the retry must replay that event, never create a second meeting.
  const createdMeetingRef = useRef<{ id: string; title: string } | null>(null);
  const clearAttempt = () => {
    createKey.reset();
    attemptDayRef.current = null;
    createdMeetingRef.current = null;
  };

  // The dialog fills once per opening. The zone is part of the opening: the persisted zone loads
  // with the provider, and a deliberate zone change re-presets the date. The midnight roll of the
  // zone today, or the calendar's selected date changing while the dialog is open, does not refill,
  // so what the user is typing stays.
  const filledRef = useRef<string | null>(null);
  useEffect(() => {
    if (!open) {
      filledRef.current = null;
      attemptDayRef.current = null;
      createdMeetingRef.current = null;
      return;
    }
    if (filledRef.current === primaryIanaTz) return;
    filledRef.current = primaryIanaTz;
    attemptDayRef.current = null;
    createdMeetingRef.current = null;
    setTitle('');
    setKind('instant');
    setParticipantIds([]);
    setIsLobbyEnabled(false);
    setMeetingDate(calendarSelectedDate || zoneToday);
    setStartHour('15');
    setAddToCalendar(false);
  }, [open, calendarSelectedDate, zoneToday, primaryIanaTz]);

  const handleKindChange = (next: 'instant' | 'scheduled') => {
    setKind(next);
    if (next === 'instant') setMeetingDate(zoneToday);
    setAddToCalendar(next === 'scheduled');
  };

  // Instant rooms always start today; scheduled meetings use the picked date.
  const displayDate = kind === 'instant' ? zoneToday : meetingDate || zoneToday;

  const otherUsers = useMemo(
    () => users.filter((u) => u.id !== currentUser.id),
    [users, currentUser.id]
  );

  const toggleParticipant = (uid: string) => {
    setParticipantIds((prev) =>
      prev.includes(uid) ? prev.filter((id) => id !== uid) : [...prev, uid]
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || submitting || createMeeting.isPending) return;
    setSubmitting(true);
    try {
      if (addToCalendar) {
        // The linked flow needs the conference call on the same door as the meeting (the same rule
        // as the calendar form's `useRsvpEnabled`); across doors it would 503 with no media plane.
        const linked = route('calendar.rsvp') === route('meetings') && route('meetings') !== 'hidden';
        await (linked ? handleSubmitWithCalendar() : handleSubmitUnlinked());
        return;
      }
      if (createdMeetingRef.current) {
        setActiveMeetingId(createdMeetingRef.current.id);
        clearAttempt();
        onOpenChange(false);
        return;
      }
      try {
        const created = await createMeeting.mutateAsync({
          title: title.trim(),
          kind,
          participantIds,
          isLobbyEnabled,
        });
        setActiveMeetingId(created.id);
        onOpenChange(false);
      } catch {
        showToast('Could not create meeting', 'Please check the meeting details and try again.', 'info');
      }
    } finally {
      setSubmitting(false);
    }
  };

  // The calendar event both submit paths create: one hour at the chosen start, the creator and the
  // participants invited. An instant meeting books the day it is submitted on — the dialog may have
  // been open across midnight — a scheduled one its picked date.
  const eventInput = (eventTitle: string): CreateEventRequest => {
    if (kind === 'instant' && attemptDayRef.current === null) {
      attemptDayRef.current = calendarNowInZone(Date.now(), primaryIanaTz).dateIso;
    }
    const day = kind === 'instant' ? attemptDayRef.current! : displayDate;
    const hour = Number(resolveStartHour(startHour, getStartTimeOptions(workStartHour, workEndHour, Number(startHour)), workStartHour));
    const hh = String(Math.floor(hour)).padStart(2, '0');
    const mm = String(Math.round((hour % 1) * 60)).padStart(2, '0');
    return {
      title: eventTitle,
      layer: 'personal',
      color: 'blue',
      location: kind === 'instant' ? 'Achilles Video Room · Live' : 'Achilles Video Room',
      attendeeIds: [currentUser.id, ...participantIds],
      roomId: null,
      isAllDay: false,
      startLocal: `${day}T${hh}:${mm}:00`,
      timeZone: primaryIanaTz,
      durationMinutes: 60,
    };
  };

  // A meeting is linked to a calendar event only through the conference endpoint, which provisions
  // the meeting itself; writing `conference.meetingId` on create is refused (400 `/conference`).
  const handleSubmitWithCalendar = async () => {
    let event;
    try {
      event = await createEvent.mutateAsync({ body: eventInput(title.trim()), idempotencyKey: createKey.getKey() });
      clearAttempt();
    } catch (err) {
      showToast('Could not add to calendar', formatUserFacingError(err, 'Please check the event details and try again.'), 'info');
      return;
    }
    try {
      const withConference = await addConference.mutateAsync(event.id);
      const meetingId = achillesConferenceOf(withConference.conference)?.meetingId;
      if (!meetingId) throw new Error('Missing conference meetingId');
      if (isLobbyEnabled) {
        await patchMeeting.mutateAsync({ id: meetingId, patch: { isLobbyEnabled: true } });
      }
      setActiveMeetingId(meetingId);
    } catch (err) {
      if (isMeetingsUnavailable(err)) {
        showToast(MEETINGS_UNAVAILABLE_TOAST, undefined, 'info');
      } else {
        showToast('Event saved, but the Achilles Meeting could not be added.', formatUserFacingError(err, GENERIC_ERROR_TEXT), 'info');
      }
    }
    onOpenChange(false);
  };

  // Across doors there is no conference call to link through: the meeting and the event are two
  // separate creates, and the event never carries a `conference` field.
  const handleSubmitUnlinked = async () => {
    let created = createdMeetingRef.current;
    if (!created) {
      try {
        created = await createMeeting.mutateAsync({
          title: title.trim(),
          kind,
          participantIds,
          isLobbyEnabled,
        });
      } catch {
        showToast('Could not create meeting', 'Please check the meeting details and try again.', 'info');
        return;
      }
      createdMeetingRef.current = created;
      setActiveMeetingId(created.id);
    }
    try {
      await createEvent.mutateAsync({ body: eventInput(created.title), idempotencyKey: createKey.getKey() });
      clearAttempt();
    } catch (err) {
      if (isApiError(err) && err.status >= 400 && err.status < 500) {
        showToast(
          'Could not add to calendar',
          formatUserFacingError(err, 'Please check the event details and try again.'),
          'info',
        );
        return;
      }
      // Stay open: the event may already be committed, so closing would discard the key and a
      // manual re-create could duplicate it. The retry skips the meeting and replays this event.
      showToast(
        'Meeting created, but the calendar event was not added',
        'Click Create Meeting again to retry adding it. Your meeting will not be created twice.',
        'info',
      );
      return;
    }
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="New Meeting"
        description="Start an instant video room or schedule an upcoming meeting."
        className="max-w-lg p-0 overflow-hidden max-h-[88vh] flex flex-col"
      >
        <form onSubmit={handleSubmit} className="flex flex-col flex-1 min-h-0 overflow-hidden">
          <div className="p-5 space-y-4 overflow-y-auto flex-1 min-h-0">
            <div className="space-y-1.5">
              <label htmlFor="new-meeting-title" className="text-xs font-medium text-foreground block">
                Meeting Title
              </label>
              <input
                id="new-meeting-title"
                type="text"
                autoFocus
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Add meeting title"
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
              />
            </div>

            <div className="space-y-1.5">
              <span className="text-xs font-medium text-foreground block">Meeting Type</span>
              <SegmentedControl<'instant' | 'scheduled'>
                size="md"
                fullWidth
                value={kind}
                onValueChange={handleKindChange}
                ariaLabel="Meeting type"
                options={[
                  {
                    value: 'instant',
                    label: 'Instant',
                    icon: <Video className="h-3.5 w-3.5" />,
                  },
                  {
                    value: 'scheduled',
                    label: 'Scheduled',
                    icon: <CalendarIcon className="h-3.5 w-3.5" />,
                  },
                ]}
              />
            </div>

            <NewMeetingCalendarFields
              isInstant={kind === 'instant'}
              date={displayDate}
              onDateChange={setMeetingDate}
              startHour={startHour}
              onStartHourChange={setStartHour}
              addToCalendar={addToCalendar}
              onAddToCalendarChange={setAddToCalendar}
            />

            <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/35 px-3.5 py-2.5">
              <label htmlFor="new-meeting-lobby" className="min-w-0 cursor-pointer">
                <p className="text-xs font-medium text-foreground">Lobby (Waiting Room)</p>
                <p className="text-[11px] text-muted-foreground">
                  Require host approval before invitees enter the room
                </p>
              </label>
              <Switch
                id="new-meeting-lobby"
                checked={isLobbyEnabled}
                onCheckedChange={setIsLobbyEnabled}
                aria-label="Lobby"
              />
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">
                  Invitees ({1 + participantIds.length})
                </span>
                <span className="text-[11px] text-muted-foreground">Host is auto-included</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/35 bg-primary/10 px-2.5 py-1 text-xs font-medium text-foreground">
                  <UserAvatar user={currentUser} size="xs" />
                  <span>{currentUser.name.split(' ')[0]} (Host)</span>
                </span>

                {otherUsers.map((u) => {
                  const selected = participantIds.includes(u.id);
                  return (
                    <button
                      key={u.id}
                      type="button"
                      onClick={() => toggleParticipant(u.id)}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-[transform,background-color,border-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer ${
                        selected
                          ? 'border-primary bg-primary/10 text-foreground'
                          : 'border-border bg-background text-muted-foreground hover:text-foreground hover:bg-muted/50'
                      }`}
                    >
                      <UserAvatar user={u} size="xs" />
                      <span>{u.name}</span>
                      {selected && <Check className="h-3 w-3 text-primary shrink-0" />}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-end gap-2 shrink-0">
            <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="default"
              size="sm"
              disabled={!title.trim() || submitting || createMeeting.isPending}
            >
              Create Meeting
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
