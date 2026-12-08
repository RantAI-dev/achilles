import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { RoomResponse } from '../../api/clients/calendar';
import type { TeamResponse } from '../../api/clients/teams';
import {
  achillesConferenceOf,
  useCreateEvent,
  usePatchEvent,
} from '../../api/queries/useCalendar';
import { Button } from '../../components/ui/button';
import { DatePicker } from '../../components/ui/date-picker';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { Select, type SelectOption } from '../../components/ui/select';
import { Switch } from '../../components/ui/switch';
import {
  DURATION_OPTIONS,
  clampEventSlot,
  formatHour,
  formatShortDate,
  getStartTimeOptions,
  getTodayIso,
  getWeekday,
} from '../../lib/schedule';
import { useSession } from '../../auth/SessionContext';
import { useAchilles } from '../../store/AchillesContext';
import type { CreateEventPrefill } from '../../store/calendarUiStore';
import type { CalendarLayer, CompanyHoliday, OrganizationCalendarSettings } from '../../types/achilles';
import { buildStartLocal, type CalendarViewEvent } from './calendarMappers';
import { EventFormRoomAndAttendees } from './EventFormRoomAndAttendees';
import {
  buildEventRequestPayload,
  handleEventMutationError,
  useEventFormChecks,
} from './useEventFormChecks';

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
  const { currentUser, users, createMeeting } = useAchilles();
  const { me } = useSession();
  const callerId = me?.user.id ?? currentUser.id;
  const createEventMutation = useCreateEvent();
  const patchEventMutation = usePatchEvent();

  const todayIso = getTodayIso();
  const roomById = useMemo(() => new Map(rooms.map((r) => [r.id, r])), [rooms]);
  const startTimeOptions = useMemo<SelectOption<string>[]>(
    () => getStartTimeOptions(calSettings.workStartHour, calSettings.workEndHour),
    [calSettings.workStartHour, calSettings.workEndHour]
  );

  const [title, setTitle] = useState('');
  const [isAllDay, setIsAllDay] = useState(false);
  const [eventDate, setEventDate] = useState(selectedDate || todayIso);
  const [endDate, setEndDate] = useState(selectedDate || todayIso);
  const [startHour, setStartHour] = useState('10');
  const [duration, setDuration] = useState('1');
  const [layer, setLayer] = useState<CalendarLayer>('personal');
  const [teamId, setTeamId] = useState('');
  const [roomId, setRoomId] = useState('');
  const [location, setLocation] = useState('');
  const [attendeeIds, setAttendeeIds] = useState<string[]>([]);
  const [addVideoRoom, setAddVideoRoom] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setFieldErrors({});
    setFormError(null);

    if (editingEvent) {
      setTitle(editingEvent.title);
      setIsAllDay(editingEvent.isAllDay);
      setEventDate(editingEvent.isAllDay ? (editingEvent.startOn ?? editingEvent.date) : editingEvent.date);
      setEndDate(editingEvent.isAllDay ? (editingEvent.endOn ?? editingEvent.date) : editingEvent.date);
      const clamped = clampEventSlot(
        editingEvent.startHour,
        editingEvent.durationHours,
        calSettings.workStartHour,
        calSettings.workEndHour
      );
      setStartHour(String(clamped.startHour));
      setDuration(String(clamped.durationHours));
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
      return;
    }

    const initialDate = prefill?.date || selectedDate || todayIso;
    const rawStart =
      typeof prefill?.startHour === 'number'
        ? prefill.startHour
        : Math.min(Math.max(calSettings.workStartHour, 10), calSettings.workEndHour - 1);
    const clamped = clampEventSlot(
      rawStart,
      1,
      calSettings.workStartHour,
      calSettings.workEndHour
    );
    const preferredRoomId =
      !isGuest && prefill?.roomId && roomById.has(prefill.roomId) ? prefill.roomId : '';

    setTitle(prefill?.title ?? '');
    setIsAllDay(false);
    setEventDate(initialDate);
    setEndDate(initialDate);
    setStartHour(String(clamped.startHour));
    setDuration(String(clamped.durationHours));
    setRoomId(preferredRoomId);
    setLayer(isGuest ? 'personal' : preferredRoomId ? 'rooms' : 'personal');
    setTeamId(callerTeams[0]?.id ?? '');
    setLocation('');
    setAttendeeIds(isGuest ? [] : (prefill?.attendeeIds ?? []));
    setAddVideoRoom(false);
  }, [
    open,
    editingEvent,
    prefill,
    selectedDate,
    todayIso,
    calSettings.workStartHour,
    calSettings.workEndHour,
    isGuest,
    roomById,
    callerTeams,
    callerId,
  ]);

  const modalClampedSlot = useMemo(
    () =>
      clampEventSlot(
        Number(startHour),
        Number(duration),
        calSettings.workStartHour,
        calSettings.workEndHour
      ),
    [startHour, duration, calSettings.workStartHour, calSettings.workEndHour]
  );

  const startLocal = buildStartLocal(eventDate, modalClampedSlot.startHour);
  const durationMinutes = Math.round(modalClampedSlot.durationHours * 60);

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
  });

  const availableDurationOptions = useMemo<SelectOption<string>[]>(() => {
    const startNum = Number(startHour);
    const safeStart = Number.isFinite(startNum) ? startNum : calSettings.workStartHour;
    const maxDuration = Math.max(0.5, calSettings.workEndHour - safeStart);
    const filtered = DURATION_OPTIONS.filter((opt) => Number(opt.value) <= maxDuration);
    return filtered.length > 0 ? filtered : [DURATION_OPTIONS[0]];
  }, [startHour, calSettings.workStartHour, calSettings.workEndHour]);

  const handleStartHourChange = (nextStart: string) => {
    setStartHour(nextStart);
    const startNum = Number(nextStart);
    const safeStart = Number.isFinite(startNum) ? startNum : calSettings.workStartHour;
    const maxDuration = Math.max(0.5, calSettings.workEndHour - safeStart);
    if (Number(duration) > maxDuration) {
      const fallback = [...DURATION_OPTIONS].reverse().find((opt) => Number(opt.value) <= maxDuration);
      setDuration(fallback ? fallback.value : '0.5');
    }
  };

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

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = title.trim();
    if (!trimmed) return;

    setFieldErrors({});
    setFormError(null);

    const safeLayer: CalendarLayer = isGuest
      ? 'personal'
      : isAllDay && layer === 'rooms'
        ? 'personal'
        : layer;
    const resolvedRoomId = !isGuest && !isAllDay && roomId ? roomId : null;
    const resolvedTeamId = !isGuest && safeLayer === 'team' && teamId ? teamId : null;
    const resolvedAttendees = isGuest ? [] : attendeeIds;

    let conference: unknown = editingEvent?.conference ?? null;
    if (!isGuest && addVideoRoom) {
      const existingConf = editingEvent ? achillesConferenceOf(editingEvent.conference) : null;
      if (existingConf) {
        conference = existingConf;
      } else {
        const createdMeeting = createMeeting({
          title: trimmed,
          status: 'upcoming',
          timeLabel: isAllDay
            ? formatShortDate(eventDate)
            : `${formatShortDate(eventDate)} · ${formatHour(modalClampedSlot.startHour)}`,
          participantIds: Array.from(new Set([callerId, ...resolvedAttendees])),
          addToCalendar: false,
          date: eventDate,
          startHour: modalClampedSlot.startHour,
        });
        if (createdMeeting) {
          conference = { provider: 'achilles', meetingId: createdMeeting.id };
        }
      }
    } else if (!addVideoRoom) {
      conference = null;
    }

    const body = buildEventRequestPayload({
      title: trimmed,
      layer: safeLayer,
      location,
      attendeeIds: resolvedAttendees,
      teamId: resolvedTeamId,
      roomId: resolvedRoomId,
      conference,
      isAllDay,
      eventDate,
      endDate,
      startLocal,
      ianaTimeZone,
      durationMinutes,
    });

    try {
      if (editingEvent) {
        await patchEventMutation.mutateAsync({ id: editingEvent.id, body });
      } else {
        await createEventMutation.mutateAsync(body);
      }
      onSaved(eventDate);
      onOpenChange(false);
    } catch (err) {
      await handleEventMutationError(err, {
        resolvedRoomId,
        isAllDay,
        refreshRoomAvailability,
        setFieldErrors,
        setFormError,
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={editingEvent ? 'Edit Event' : 'New Event'}
        description="Schedule an event or reserve a meeting room."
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

            <div className="flex items-center justify-between gap-2">
              <label htmlFor="event-all-day" className="text-xs font-medium text-foreground cursor-pointer">
                All-day event
              </label>
              <Switch
                id="event-all-day"
                checked={isAllDay}
                onCheckedChange={handleToggleAllDay}
                aria-label="All-day event"
              />
            </div>

            {isAllDay ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-foreground block">Start Date</span>
                  <DatePicker
                    value={eventDate}
                    onValueChange={(d) => {
                      setEventDate(d);
                      if (endDate < d) setEndDate(d);
                    }}
                    weekStartsOn={calSettings.weekStartsOn}
                    workingDays={calSettings.workingDays}
                    holidayByDate={holidayByDate}
                    aria-label="Start date"
                    className="w-full"
                  />
                  {fieldErrors.startOn && (
                    <p className="text-xs text-rose-600 dark:text-rose-400">{fieldErrors.startOn}</p>
                  )}
                </div>
                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-foreground block">End Date</span>
                  <DatePicker
                    value={endDate}
                    onValueChange={setEndDate}
                    weekStartsOn={calSettings.weekStartsOn}
                    workingDays={calSettings.workingDays}
                    holidayByDate={holidayByDate}
                    aria-label="End date"
                    className="w-full"
                  />
                  {fieldErrors.endOn && (
                    <p className="text-xs text-rose-600 dark:text-rose-400">{fieldErrors.endOn}</p>
                  )}
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-foreground block">Date</span>
                  <DatePicker
                    value={eventDate}
                    onValueChange={setEventDate}
                    weekStartsOn={calSettings.weekStartsOn}
                    workingDays={calSettings.workingDays}
                    holidayByDate={holidayByDate}
                    aria-label="Event date"
                    className="w-full"
                  />
                </div>
                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-foreground block">Start Time</span>
                  <Select
                    value={startHour}
                    onValueChange={handleStartHourChange}
                    options={startTimeOptions}
                    aria-label="Start time"
                    className="w-full"
                  />
                  {fieldErrors.startLocal && (
                    <p className="text-xs text-rose-600 dark:text-rose-400">{fieldErrors.startLocal}</p>
                  )}
                </div>
                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-foreground block">Duration</span>
                  <Select
                    value={duration}
                    onValueChange={setDuration}
                    options={availableDurationOptions}
                    aria-label="Event duration"
                    className="w-full"
                  />
                  {fieldErrors.durationMinutes && (
                    <p className="text-xs text-rose-600 dark:text-rose-400">
                      {fieldErrors.durationMinutes}
                    </p>
                  )}
                </div>
              </div>
            )}

            {(selectedDateHoliday || !selectedDateIsWorking) && (
              <div
                className={`flex items-center gap-2 rounded-md border px-3 py-2 text-xs ${
                  selectedDateHoliday?.kind === 'public'
                    ? 'border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                    : 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                }`}
              >
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {selectedDateHoliday
                    ? `${selectedDateHoliday.kind === 'public' ? 'Public holiday' : 'Company off day'}: ${selectedDateHoliday.name}`
                    : 'This date is outside standard company working days.'}
                </span>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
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

              <div className="space-y-1.5">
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
              slotStartHour={modalClampedSlot.startHour}
              slotDurationHours={modalClampedSlot.durationHours}
              ianaTimeZone={ianaTimeZone}
              addVideoRoom={addVideoRoom}
              onAddVideoRoomChange={setAddVideoRoom}
              currentUser={currentUser}
              permittedAttendees={permittedAttendees}
              attendeeIds={attendeeIds}
              onToggleAttendee={toggleAttendee}
              attendeeWarnings={attendeeWarnings}
            />
          </div>

          <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-end gap-2 shrink-0">
            <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="default"
              size="sm"
              disabled={!title.trim() || roomConflicts.length > 0 || isSaving}
            >
              {isSaving ? 'Saving…' : editingEvent ? 'Save Changes' : 'Schedule Event'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
