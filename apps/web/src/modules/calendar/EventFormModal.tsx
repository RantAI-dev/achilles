import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { RoomResponse } from '../../api/clients/calendar';
import type { TeamResponse } from '../../api/clients/teams';
import { useAccess } from '../../api/AccessProvider';
import {
  achillesConferenceOf,
  useCreateEvent,
  usePatchEvent,
} from '../../api/queries/useCalendar';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { Select, type SelectOption } from '../../components/ui/select';
import { getWeekday } from '../../lib/schedule';
import { useAchilles } from '../../store/AchillesContext';
import type { CreateEventPrefill } from '../../store/calendarUiStore';
import type { CalendarLayer, CompanyHoliday, OrganizationCalendarSettings } from '../../types/achilles';
import type { SeriesStart } from '../../lib/rrule';
import { calendarNowInZone } from './calendarNow';
import { buildStartLocal, type CalendarViewEvent } from './calendarMappers';
import { EventFormRecurrence } from './EventFormRecurrence';
import { EventFormReminder, DEFAULT_REMINDER, reminderPatch, reminderValueOf } from './EventFormReminder';
import { EventFormRoomAndAttendees } from './EventFormRoomAndAttendees';
import { EventFormWhen } from './EventFormWhen';
import { RecurrenceScopeDialog } from './RecurrenceScopeDialog';
import { defaultRepeatState } from './recurrenceRule';
import { isExceptionRow, type SeriesScope } from './recurrenceScope';
import { applyStoredZoneToBody, seriesStartOfView, startTouchedByForm } from './seriesStartShift';
import { useRecurrenceEnabled } from './useRecurrenceEnabled';
import { useRecurrenceForm } from './useRecurrenceForm';
import { useMasterSeries, useSeriesEdit } from './useSeriesEdit';
import { applyConferencePatch, conferenceEditPlan, type ConferenceEditPlan, type ConferenceEditScope } from './conferenceEdit';
import { useConferenceLink } from './useConferenceLink';
import { roomConflictSummary } from './roomConflictLines';
import { useRsvpEnabled } from './useRsvpEnabled';
import { useEventFormTimes } from './useEventFormTimes';
import {
  buildEventRequestPayload, guestEditRoomRelease,
  handleEventMutationError,
  useEventFormChecks,
} from './useEventFormChecks';
import { useActingCaller } from '../../store/useActingCaller';
import { isApiError } from '../../api/errors';
import { useFormIdempotencyKey } from '../../lib/useFormIdempotencyKey';

interface EventFormModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editingEvent: CalendarViewEvent | null;
  prefill: CreateEventPrefill | null;
  selectedDate: string;
  ianaTimeZone: string;
  calSettings: OrganizationCalendarSettings;
  holidayByDate: ReadonlyMap<string, CompanyHoliday>;
  rooms: readonly RoomResponse[];
  callerTeams: readonly TeamResponse[];
  isGuest: boolean;
  onSaved: (targetDate: string) => void;
}

export const EventFormModal: React.FC<EventFormModalProps> = ({
  open,
  onOpenChange,
  editingEvent,
  prefill,
  selectedDate,
  ianaTimeZone,
  calSettings,
  holidayByDate,
  rooms,
  callerTeams,
  isGuest,
  onSaved,
}) => {
  const { currentUser, users } = useAchilles();
  const { canAccess } = useAccess();
  const callerId = useActingCaller().id;
  const createEventMutation = useCreateEvent();
  const patchEventMutation = usePatchEvent();
  const syncConference = useConferenceLink();

  const todayIso = calendarNowInZone(Date.now(), ianaTimeZone).dateIso;
  const roomById = useMemo(() => new Map(rooms.map((r) => [r.id, r])), [rooms]);
  const times = useEventFormTimes({
    open,
    editingEvent,
    prefill,
    workStartHour: calSettings.workStartHour,
    workEndHour: calSettings.workEndHour,
  });

  const [title, setTitle] = useState('');
  const [isAllDay, setIsAllDay] = useState(false);
  const [eventDate, setEventDate] = useState(selectedDate || todayIso);
  const [endDate, setEndDate] = useState(selectedDate || todayIso);
  const [layer, setLayer] = useState<CalendarLayer>('personal');
  const [teamId, setTeamId] = useState('');
  const [roomId, setRoomId] = useState('');
  const [location, setLocation] = useState('');
  const [attendeeIds, setAttendeeIds] = useState<string[]>([]);
  const [addVideoRoom, setAddVideoRoom] = useState(false);
  const [reminder, setReminder] = useState(DEFAULT_REMINDER);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);

  // A different event or prefill is another opening; the same data changing later — a rooms or teams
  // refetch, a live update, the midnight roll of today — must not wipe what the user is typing.
  const openingIdentity = editingEvent ? `edit:${editingEvent.id}` : `new:${JSON.stringify(prefill ?? null)}`;
  // One create key per opening: a retry after a lost reply replays, never duplicates. Background
  // rooms/teams refetches change neither `open` nor the opening identity, so the key holds.
  const createKey = useFormIdempotencyKey(open && editingEvent === null, openingIdentity);
  // The slot of a create whose reply was lost (network/5xx): the server may have committed it, so a
  // delayed availability answer can report that very booking as a conflict. While the slot is
  // unchanged the retry must stay clickable to replay with the same key; changing room/time/date
  // makes the keys differ and the conflict disables Save again.
  const [ambiguousSlot, setAmbiguousSlot] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const openingRef = useRef<string | null>(null);
  useEffect(() => {
    if (!open) { openingRef.current = null; setAmbiguousSlot(null); return; }
    if (openingRef.current === openingIdentity) return;
    openingRef.current = openingIdentity;
    setAmbiguousSlot(null);
    setFieldErrors({});
    setFormError(null);

    if (editingEvent) {
      setTitle(editingEvent.title);
      setIsAllDay(editingEvent.isAllDay);
      setEventDate(editingEvent.isAllDay ? (editingEvent.startOn ?? editingEvent.date) : editingEvent.date);
      setEndDate(editingEvent.isAllDay ? (editingEvent.endOn ?? editingEvent.date) : editingEvent.date);
      setLayer(isGuest ? 'personal' : editingEvent.layer);
      setTeamId(editingEvent.teamId ?? callerTeams[0]?.id ?? '');
      setRoomId(!isGuest && editingEvent.roomId ? editingEvent.roomId : '');
      setLocation(editingEvent.location);
      setAttendeeIds(
        isGuest
          ? []
          : editingEvent.attendees
              .map((a) => a.userId)
              .filter((id) => id !== callerId)
      );
      setAddVideoRoom(achillesConferenceOf(editingEvent.conference) !== null);
      setReminder(reminderValueOf(editingEvent.reminderMinutes));
      return;
    }

    const initialDate = prefill?.date || selectedDate || todayIso;
    const preferredRoomId =
      !isGuest && prefill?.roomId && roomById.has(prefill.roomId) ? prefill.roomId : '';

    setTitle(prefill?.title ?? '');
    setIsAllDay(false);
    setEventDate(initialDate);
    setEndDate(initialDate);
    setRoomId(preferredRoomId);
    setLayer(isGuest ? 'personal' : (prefill?.layer ?? (preferredRoomId ? 'rooms' : 'personal')));
    setTeamId(callerTeams[0]?.id ?? '');
    setLocation('');
    setAttendeeIds(isGuest ? [] : (prefill?.attendeeIds ?? []));
    setAddVideoRoom(false);
    setReminder(DEFAULT_REMINDER);
  }, [
    open, openingIdentity, editingEvent, prefill, selectedDate, todayIso,
    calSettings.workStartHour, calSettings.workEndHour, isGuest, roomById, callerTeams, callerId,
  ]);

  const formSlot = { startHour: times.startHourValue, durationHours: times.durationHoursValue };

  const startLocal = buildStartLocal(eventDate, formSlot.startHour);
  const durationMinutes = Math.round(formSlot.durationHours * 60);

  const recurrenceOn = useRecurrenceEnabled();
  const rsvpOn = useRsvpEnabled();
  const hadMeeting = editingEvent !== null && achillesConferenceOf(editingEvent.conference) !== null;
  // The reminder is for the organizer's own events; an out-of-office row has none.
  const showReminder = rsvpOn && editingEvent?.kind !== 'ooo';
  // An out-of-office row has no meeting, like it has no reminder.
  const isOoo = editingEvent?.kind === 'ooo';
  const showMeetingSwitch = rsvpOn && !isGuest && !isOoo && canAccess('meetings') && (editingEvent === null || editingEvent.organizerId === callerId);
  const wantMeeting = showMeetingSwitch ? addVideoRoom : hadMeeting;
  const reminderSend = showReminder ? reminderPatch(reminder, editingEvent) : undefined;
  const reminderChanged = reminderSend !== undefined && editingEvent !== null;
  const hasRoom = !isAllDay && (isGuest ? editingEvent?.roomId != null && editingEvent.roomId !== '' : roomId !== '');
  const formStart: SeriesStart = isAllDay
    ? { kind: 'allDay', startOn: eventDate, endOn: endDate >= eventDate ? endDate : eventDate }
    : { kind: 'timed', startLocal, timeZone: ianaTimeZone, durationMinutes };
  // Only a non-exception occurrence carries a rule the form can edit (its seriesId is its own id, or null).
  const storedRule = editingEvent && !isExceptionRow(editingEvent) && editingEvent.rrule ? editingEvent.rrule : null;
  const startTouched = startTouchedByForm({ editingEvent, isAllDay, eventDate, endDate, startLocal, durationMinutes });
  const masterSeries = useMasterSeries({ enabled: recurrenceOn || (editingEvent !== null && isExceptionRow(editingEvent)), open, editingEvent });
  const occurrenceStartView = editingEvent ? seriesStartOfView(editingEvent) : null;
  const seriesStoredRule = storedRule ?? masterSeries.master?.rrule ?? null;
  /** The meeting goes on the series master, the row an occurrence or exception belongs to. */
  const meetingTargetOf = (ev: CalendarViewEvent) => ev.seriesId ?? ev.id;
  const meetingInput = { want: wantMeeting, had: hadMeeting, master: masterSeries.master, masterError: masterSeries.isError, oldMasterId: editingEvent ? meetingTargetOf(editingEvent) : null };
  const repeat = useRecurrenceForm({
    open,
    openingKey: openingIdentity,
    initial: defaultRepeatState(prefill?.date || selectedDate || todayIso),
    start: formStart, viewerTimeZone: ianaTimeZone,
    hasRoom,
    storedRule,
    occurrenceStart: occurrenceStartView,
  });
  const showRepeat = recurrenceOn && (editingEvent === null || storedRule !== null);
  const series = useSeriesEdit({
    enabled: recurrenceOn,
    editingEvent,
    edits: repeat.edits,
    ruleTouched: repeat.changed,
    startTouched,
    formStart, viewerTimeZone: ianaTimeZone,
    masterSeries,
    storedRule: seriesStoredRule,
    hasRoom,
    newRule: repeat.rule,
  });

  const { roomConflicts, roomCheckFailed, refreshRoomAvailability, attendeeWarnings } =
    useEventFormChecks({
    open,
    isGuest,
    isAllDay,
    roomId,
    eventDate,
    endDate,
    startLocal,
    durationMinutes,
    ianaTimeZone,
    editingEventId: editingEvent?.id ?? null,
    attendeeIds,
    series: series.seriesCheck,
  });

  const handleLayerChange = (nextLayer: CalendarLayer) => {
    setLayer(nextLayer);
    if (nextLayer === 'team' && !teamId && callerTeams.length > 0) {
      setTeamId(callerTeams[0].id);
    }
    if (nextLayer === 'rooms' && !roomId && rooms.length > 0) {
      setRoomId(rooms[0].id);
    }
  };

  const handleToggleAllDay = (nextAllDay: boolean) => {
    setIsAllDay(nextAllDay);
    if (nextAllDay) {
      setRoomId('');
      if (layer === 'rooms') setLayer('personal');
      if (endDate < eventDate) setEndDate(eventDate);
    }
  };

  const layerOptions = useMemo<SelectOption<CalendarLayer>[]>(() => {
    if (isGuest) return [{ value: 'personal', label: 'Personal' }];
    const base: SelectOption<CalendarLayer>[] = [
      { value: 'personal', label: 'Personal' },
      { value: 'team', label: 'Team Sync' },
    ];
    if (!isAllDay) base.push({ value: 'rooms', label: 'Meeting Rooms' });
    return base;
  }, [isGuest, isAllDay]);

  const teamOptions = useMemo<SelectOption<string>[]>(
    () => callerTeams.map((t) => ({ value: t.id, label: t.name })),
    [callerTeams]
  );

  const permittedAttendees = useMemo(
    () => (isGuest ? [] : users.filter((u) => u.id !== callerId)),
    [isGuest, users, callerId]
  );

  const toggleAttendee = (uid: string) => {
    setAttendeeIds((prev) =>
      prev.includes(uid) ? prev.filter((id) => id !== uid) : [...prev, uid]
    );
  };

  const selectedDateHoliday = holidayByDate.get(eventDate);
  const selectedDateIsWorking = calSettings.workingDays.includes(getWeekday(eventDate));
  const isSaving = createEventMutation.isPending || patchEventMutation.isPending;
  const slotKey = JSON.stringify({
    roomId, isAllDay, eventDate, endDate, startLocal, durationMinutes,
    rule: recurrenceOn ? repeat.rule : null,
  });
  const ambiguousCreate = ambiguousSlot !== null && ambiguousSlot === slotKey;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    // Synchronous guard: `isPending` flips after this tick, so a same-tick double submit would
    // otherwise start a second create before React re-renders.
    if (submittingRef.current) return;
    const trimmed = title.trim();
    if (!trimmed) return;
    submittingRef.current = true;
    try {
    setFieldErrors({});
    setFormError(null);
    const ruleError = series.seriesEdit ? series.formError : recurrenceOn ? repeat.error : null;
    if (ruleError) { setFormError(ruleError); return; }

    const safeLayer: CalendarLayer = isGuest
      ? 'personal'
      : isAllDay && layer === 'rooms'
        ? 'personal'
        : layer;
    const resolvedRoomId = !isGuest && !isAllDay && roomId ? roomId : null;
    const resolvedTeamId = !isGuest && safeLayer === 'team' && teamId ? teamId : null;
    const resolvedAttendees = isGuest ? [] : attendeeIds;

    // A guest edit omits the fields it may not change, so the server keeps the stored values.
    const guestEdit = isGuest && editingEvent !== null;
    const body = buildEventRequestPayload({
      title: trimmed,
      location,
      ...(guestEdit ? guestEditRoomRelease(editingEvent, isAllDay) : { layer: safeLayer, attendeeIds: resolvedAttendees, teamId: resolvedTeamId, roomId: resolvedRoomId }),
      ...(reminderSend !== undefined ? { reminderMinutes: reminderSend } : {}),
      isAllDay,
      eventDate,
      endDate,
      startLocal,
      ianaTimeZone,
      durationMinutes,
    });

    if (series.seriesEdit) {
      series.askScope(body);
      return;
    }

    // An exception row saved without a scope is a "this" edit: its meeting change rides in the PATCH.
    const plainScope: ConferenceEditScope = editingEvent ? (isExceptionRow(editingEvent) ? 'this' : 'single') : 'new';
    const plan = conferenceEditPlan({ ...meetingInput, scope: plainScope });
    if (plan.refuse) { setFormError(plan.refuse); return; }
    applyConferencePatch(body, plan);
    applyStoredZoneToBody(body, editingEvent ? seriesStartOfView(editingEvent) : null);
    try {
      if (editingEvent) {
        const saved = await patchEventMutation.mutateAsync({ id: editingEvent.id, body });
        await finishSave(conferenceEditPlan({ ...meetingInput, scope: plainScope, saved }), saved.id);
      } else {
        const saved = await createEventMutation.mutateAsync({
          body: recurrenceOn && repeat.rule ? { ...body, rrule: repeat.rule } : body,
          idempotencyKey: createKey.getKey(),
        });
        await finishSave(conferenceEditPlan({ ...meetingInput, scope: 'new', saved }), saved.id);
      }
    } catch (err) {
      if (!editingEvent) {
        setAmbiguousSlot(!isApiError(err) || err.status >= 500 ? slotKey : null);
      }
      await onSaveError(err, resolvedRoomId);
    }
    } finally {
      submittingRef.current = false;
    }
  };

  const onSaveError = async (err: unknown, resolvedRoomId: string | null, refresh: (id: string) => Promise<void> = (id) => refreshRoomAvailability(id)) =>
    handleEventMutationError(err, {
      resolvedRoomId,
      isAllDay,
      refreshRoomAvailability: refresh,
      setFieldErrors,
      setFormError,
      // /rrule renders inline only while the repeat control is shown; otherwise it is a form error.
      renderedFields: new Set([
        'title', 'startLocal', 'durationMinutes', 'startOn', 'endOn', 'layer', 'location', 'teamId', 'roomId',
        ...(showRepeat ? ['rrule'] : []),
      ]),
    });

  /** Runs the plan's follow-up call after the save, then closes the form. A strict 400 stays open. */
  const finishSave = async (plan: ConferenceEditPlan, savedId: string) => {
    await syncConference(plan, { masterId: editingEvent ? meetingTargetOf(editingEvent) : savedId, savedId, instanceStart: editingEvent?.recurrenceInstanceStart ?? null });
    onSaved(eventDate);
    onOpenChange(false);
    // Only a completed save retires the create key: when the conference sync throws and the
    // form stays open, the retry must replay the event above instead of creating a second.
    setAmbiguousSlot(null);
    createKey.reset();
  };

  const chooseScope = async (scope: SeriesScope) => {
    // The rule must parse against the start this scope sends, not just the form's start.
    const problem = series.refusalFor(scope);
    if (problem) { setFormError(problem); series.setScopeOpen(false); return; }
    const plan = conferenceEditPlan({ ...meetingInput, scope });
    if (plan.refuse) { setFormError(plan.refuse); series.setScopeOpen(false); return; }
    const req = series.scopedFor(scope);
    if (!req) { setFormError('The series could not be loaded. Try again.'); series.setScopeOpen(false); return; }
    applyConferencePatch(req.body, plan);
    series.setScopeOpen(false);
    try {
      const saved = await patchEventMutation.mutateAsync(req);
      await finishSave(conferenceEditPlan({ ...meetingInput, scope, saved }), saved.id);
    } catch (err) {
      await onSaveError(err, !isGuest && !isAllDay && roomId ? roomId : null, (id) => refreshRoomAvailability(id, series.checkFor(scope)));
    }
  };

  return (
    <>
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={editingEvent ? 'Edit Event' : 'New Event'}
        description={isGuest ? 'Schedule an event.' : 'Schedule an event or reserve a meeting room.'}
        className="max-w-lg p-0 overflow-hidden max-h-[88vh] flex flex-col"
      >
        <form onSubmit={handleSubmit} className="flex flex-col flex-1 min-h-0 overflow-hidden">
          <div className="p-5 space-y-4 overflow-y-auto flex-1 min-h-0">
            {formError && (
              <div
                role="alert"
                className="flex items-center gap-2 rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
              >
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>{formError}</span>
              </div>
            )}

            <div className="space-y-1.5">
              <label htmlFor="new-event-title" className="text-xs font-medium text-foreground block">
                Title
              </label>
              <input
                id="new-event-title"
                type="text"
                autoFocus
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Add event title"
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
              />
              {fieldErrors.title && (
                <p className="text-xs text-rose-600 dark:text-rose-400">{fieldErrors.title}</p>
              )}
            </div>

            <EventFormWhen
              isAllDay={isAllDay}
              onToggleAllDay={handleToggleAllDay}
              eventDate={eventDate}
              endDate={endDate}
              setEventDate={setEventDate}
              setEndDate={setEndDate}
              startHour={times.startHour}
              onStartHourChange={times.onStartHourChange}
              startTimeOptions={times.startTimeOptions}
              duration={times.duration}
              setDuration={times.setDuration}
              availableDurationOptions={times.durationOptions}
              calSettings={calSettings}
              holidayByDate={holidayByDate}
              selectedDateHoliday={selectedDateHoliday}
              selectedDateIsWorking={selectedDateIsWorking}
              fieldErrors={fieldErrors}
            />

            {showRepeat && (
              <EventFormRecurrence
                state={repeat.displayState}
                onChange={repeat.setState}
                error={series.seriesEdit ? (series.formError ?? fieldErrors.rrule ?? null) : (repeat.error ?? fieldErrors.rrule ?? null)}
                preview={series.seriesEdit ? series.allPreview : repeat.preview}
                timeZone={ianaTimeZone}
                locked={series.seriesEdit !== null}
                weekStartsOn={calSettings.weekStartsOn}
                workingDays={calSettings.workingDays}
                holidayByDate={holidayByDate} startDate={eventDate} roomConflicts={roomConflicts}
                listCaption={series.seriesEdit ? 'Dates if you save for all events' : null}
                monthlyNote={storedRule ? repeat.monthlySentence : null}
                countHint={series.seriesEdit && storedRule ? repeat.countHint : null}
                zoneNote={storedRule && occurrenceStartView && occurrenceStartView.kind === 'timed' && !editingEvent?.isAllDay && ianaTimeZone !== occurrenceStartView.timeZone ? `Days and end date are in ${occurrenceStartView.timeZone} time.` : null}
              />
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {/* A guest cannot change layer: a select stuck on Personal would lie about rooms/team events. */}
              {!isGuest && (
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-foreground block">Calendar Layer</span>
                <Select
                  value={layer}
                  onValueChange={handleLayerChange}
                  options={layerOptions}
                  aria-label="Calendar layer"
                  className="w-full"
                />
                {fieldErrors.layer && (
                  <p className="text-xs text-rose-600 dark:text-rose-400">{fieldErrors.layer}</p>
                )}
              </div>
              )}

              <div className={isGuest ? 'space-y-1.5 sm:col-span-2' : 'space-y-1.5'}>
                <label
                  htmlFor="new-event-location"
                  className="text-xs font-medium text-foreground block"
                >
                  Location {roomId && !isGuest ? '(Optional override)' : ''}
                </label>
                <input
                  id="new-event-location"
                  type="text"
                  value={location}
                  onChange={(e) => setLocation(e.target.value)}
                  placeholder="Virtual Link or Address"
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
                />
                {fieldErrors.location && (
                  <p className="text-xs text-rose-600 dark:text-rose-400">{fieldErrors.location}</p>
                )}
              </div>
            </div>

            {!isGuest && layer === 'team' && (
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-foreground block">Team</span>
                <Select
                  value={teamId}
                  onValueChange={setTeamId}
                  options={teamOptions}
                  aria-label="Team"
                  className="w-full"
                />
                {fieldErrors.teamId && (
                  <p className="text-xs text-rose-600 dark:text-rose-400">{fieldErrors.teamId}</p>
                )}
              </div>
            )}

            {showReminder && <EventFormReminder value={reminder} onChange={setReminder} />}

            <EventFormRoomAndAttendees
              isGuest={isGuest}
              isAllDay={isAllDay}
              layer={layer}
              rooms={rooms}
              roomId={roomId}
              onRoomChange={setRoomId}
              roomError={fieldErrors.roomId}
              roomConflicts={roomConflicts}
              roomCheckFailed={roomCheckFailed}
              eventDate={eventDate}
              slotStartHour={formSlot.startHour}
              slotDurationHours={formSlot.durationHours}
              ianaTimeZone={ianaTimeZone}
              showMeetingSwitch={showMeetingSwitch}
              addVideoRoom={addVideoRoom}
              onAddVideoRoomChange={setAddVideoRoom}
              currentUser={currentUser}
              permittedAttendees={permittedAttendees}
              attendeeIds={attendeeIds}
              onToggleAttendee={toggleAttendee}
              attendeeWarnings={attendeeWarnings}
              existingAttendees={isGuest && editingEvent ? editingEvent.attendees : undefined}
            />
          </div>

          <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-end gap-2 shrink-0">
            {roomConflicts.length > 0 && <p role="alert" className="mr-auto min-w-0 text-xs font-medium text-rose-700 dark:text-rose-300">{roomConflictSummary(roomConflicts, ianaTimeZone)}</p>}
            <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="default"
              size="sm"
              disabled={!title.trim() || (roomConflicts.length > 0 && !series.seriesEdit && !ambiguousCreate) || isSaving || (series.seriesEdit ? series.formError !== null : recurrenceOn && repeat.error !== null)}
            >
              {isSaving ? 'Saving…' : editingEvent ? 'Save Changes' : 'Schedule Event'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
    <RecurrenceScopeDialog
      open={series.scopeOpen}
      onOpenChange={series.setScopeOpen}
      action="edit"
      allowThis={!repeat.changed && !reminderChanged}
      allowFollowing={repeat.changed || !reminderChanged}
      note={reminderChanged && !repeat.changed ? 'Reminders apply to the whole series' : null}
      onChoose={(scope) => void chooseScope(scope)}
      busy={isSaving}
      allDisabledReason={series.allDisabledReason}
      followingDisabledReason={series.followingDisabledReason}
      scopeDates={series.scopeDates && { timeZone: ianaTimeZone, byScope: series.scopeDates }}
    />
    </>
  );
};
