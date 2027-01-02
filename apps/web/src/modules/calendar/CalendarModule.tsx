import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { freeBusy, listEvents, listRoomTimeline } from '../../api/clients/calendar';
import { formatMutationError } from '../../api/errors';
import { calKeys, useCalendarQueryClient } from '../../api/queries/calendarKeys';
import { useFeatureTransport, useSessionEpoch } from '../../api/RuntimeProvider';
import {
  useCalendarEvents,
  useCreateEvent,
  useFreeBusy,
  useOrgCalendarSettings,
  useRoomTimeline,
  useRooms,
} from '../../api/queries/useCalendar';
import { useDirectory } from '../../api/queries/useContacts';
import { useTeamMembers, useTeams } from '../../api/queries/useTeams';
import type { SegmentedControlOption } from '../../components/ui/SegmentedControl';
import { canViewMeeting } from '../../lib/permissions';
import { useSmartScheduleAgenda } from './useSmartScheduleAgenda';
import {
  TIMEZONE_UTC_OFFSETS,
  addDays,
  addMonths,
  formatHour,
  formatShortDate,
  getHoursRange,
  getMonthGridDates,
  getTimezoneIana,
  getWeekDates,
  getWeekday,
  parseIsoDate,
} from '../../lib/schedule';
import { useAchilles } from '../../store/AchillesContext';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import type { CalendarViewMode, CompanyHoliday } from '../../types/achilles';
import { CalendarDayView } from './CalendarDayView';
import { CalendarHeader } from './CalendarHeader';
import { CalendarWorkLayer } from './CalendarWorkLayer';
import { calendarTitle, shownWeekNumber } from './calendarTitle';
import { CalendarMonthView } from './CalendarMonthView';
import { CalendarRoomsView } from './CalendarRoomsView';
import { CalendarWeekView } from './CalendarWeekView';
import { CalendarPhoneAgenda } from './CalendarPhoneAgenda';
import { useIsPhone } from '../../lib/phone';
import { calendarNowInZone } from './calendarNow';
import { useGridHours } from './useGridHours';
import type { FocusRequest } from './useGridScroll';
import { useMinuteTick } from './useCalendarTodayIso';
import { EventFormModal } from './EventFormModal';
import { useCalendarFocus } from './useCalendarFocus';
import { useViewedUser } from './useViewedUser';
import {
  buildStartLocal,
  buildViewWindow,
  mapEventResponseToView,
  mapFreeBusyToBusyBlocks,
  mapRoomTimelineToBookings,
  type CalendarViewEvent,
} from './calendarMappers';
import { pickSmartSlot, type SmartBusyInterval, type SmartRoomTimelineEntry } from './smartSchedule';
import { useActingCaller } from '../../store/useActingCaller';

export const CalendarModule: React.FC = () => {
  const {
    currentUser,
    users,
    meetings,
    showToast,
  } = useAchilles();

  const {
    layers,
    selectedDate: pickedDate,
    setSelectedDate,
    viewMode,
    setViewMode,
    showNonWorkingDays,
    primaryTimezone,
    setPrimaryTimezone,
    secondaryTimezone,
    setSecondaryTimezone,
    createEventModalOpen,
    setCreateEventModalOpen,
    createEventPrefill,
    openCreateEventModal,
  } = useCalendarUiStore();

  const [selectedEventKey, setSelectedEventKey] = useState<string | null>(null);
  // Set only by a focus from a notification. A click selects a popover but never scrolls the grid.
  const [focusRequest, setFocusRequest] = useState<FocusRequest | null>(null);
  const openFocusedEventKey = useCallback((key: string) => {
    setSelectedEventKey(key);
    setFocusRequest({ key });
  }, []);
  const [editingEvent, setEditingEvent] = useState<CalendarViewEvent | null>(null);
  const [smartSlotByUser, setSmartSlotByUser] = useState<Record<string, string>>({});

  const { id: callerId, isGuest } = useActingCaller();
  // A persona switch keeps this component mounted; an event selected as the last person stays shut.
  useEffect(() => setSelectedEventKey(null), [callerId]);
  const isPhone = useIsPhone();
  const [todayRequest, setTodayRequest] = useState(0);
  // A phone shows Week and Day as one agenda of the week.
  const effectiveViewMode: CalendarViewMode =
    (isGuest && viewMode === 'rooms') || (isPhone && viewMode === 'day') ? 'week' : viewMode;
  const ianaTimeZone = getTimezoneIana(primaryTimezone);

  const calSettings = useOrgCalendarSettings();
  // Working hours only bound Smart Schedule proposals; the grids themselves cover the whole day.
  const workHours = useMemo(
    () => getHoursRange(calSettings.workStartHour, calSettings.workEndHour),
    [calSettings.workStartHour, calSettings.workEndHour]
  );
  const todayIso = calendarNowInZone(Date.now(), ianaTimeZone).dateIso;
  const selectedDate = pickedDate || todayIso;

  const holidayByDate = useMemo(() => {
    const map = new Map<string, CompanyHoliday>();
    for (const h of calSettings.holidays) {
      map.set(h.date, h);
    }
    return map;
  }, [calSettings.holidays]);

  const fullWeekDates = useMemo(
    () => getWeekDates(selectedDate, calSettings.weekStartsOn),
    [selectedDate, calSettings.weekStartsOn]
  );

  const visibleWeekDates = useMemo(() => {
    if (showNonWorkingDays) return fullWeekDates;
    // The selected date keeps its column: "Today", a saved event or a notification can land on a weekend.
    const shown = fullWeekDates.filter(
      (iso) => iso === selectedDate || calSettings.workingDays.includes(getWeekday(iso))
    );
    return calSettings.workingDays.length > 0 ? shown : fullWeekDates;
  }, [fullWeekDates, showNonWorkingDays, calSettings.workingDays, selectedDate]);

  const parsedSelectedDate = useMemo(() => parseIsoDate(selectedDate), [selectedDate]);
  const monthGridCells = useMemo(
    () =>
      getMonthGridDates(
        parsedSelectedDate.getFullYear(),
        parsedSelectedDate.getMonth(),
        calSettings.weekStartsOn
      ),
    [parsedSelectedDate, calSettings.weekStartsOn]
  );

  const viewWindow = useMemo(
    () =>
      buildViewWindow(
        effectiveViewMode,
        selectedDate,
        fullWeekDates,
        monthGridCells,
        ianaTimeZone
      ),
    [effectiveViewMode, selectedDate, fullWeekDates, monthGridCells, ianaTimeZone]
  );

  const eventsQuery = useCalendarEvents(viewWindow, { includeCancelled: true });
  const roomsQuery = useRooms({ enabled: !isGuest });
  const teamsQuery = useTeams({ enabled: !isGuest });
  const directoryQuery = useDirectory({ enabled: !isGuest });
  const createEventMutation = useCreateEvent();
  const calendarQueryClient = useCalendarQueryClient();
  const calendarTransport = useFeatureTransport('calendar');
  const sessionEpoch = useSessionEpoch();
  const loadAgenda = useSmartScheduleAgenda();

  const rooms = useMemo(() => roomsQuery.data ?? [], [roomsQuery.data]);
  const roomById = useMemo(() => new Map(rooms.map((r) => [r.id, r])), [rooms]);

  const callerTeams = useMemo(() => {
    if (isGuest) return [];
    const allTeams = teamsQuery.data ?? [];
    const callerDir = directoryQuery.data?.find((d) => d.id === callerId);
    const dirTeamIds = new Set(callerDir?.teamIds ?? []);
    return allTeams.filter((t) => t.leadId === callerId || dirTeamIds.has(t.id));
  }, [isGuest, teamsQuery.data, directoryQuery.data, callerId]);

  const primaryTeamMembersQuery = useTeamMembers(callerTeams[0]?.id, {
    enabled:
      !isGuest &&
      callerTeams.length > 0 &&
      layers.team &&
      (effectiveViewMode === 'day' || effectiveViewMode === 'week'),
  });

  // The person the profile card opened is overlaid like a teammate, in day and week views.
  const viewedUser = useViewedUser({ callerId, isGuest });

  const teammateIds = useMemo(() => {
    if (isGuest) return [];
    const callerTeamIdSet = new Set(callerTeams.map((t) => t.id));
    const ids = new Set<string>();
    for (const entry of directoryQuery.data ?? []) {
      if (entry.id !== callerId && entry.teamIds.some((tid) => callerTeamIdSet.has(tid))) {
        ids.add(entry.id);
      }
    }
    for (const t of callerTeams) {
      if (t.leadId && t.leadId !== callerId) ids.add(t.leadId);
    }
    for (const m of primaryTeamMembersQuery.data ?? []) {
      if (m.userId !== callerId) ids.add(m.userId);
    }
    if (viewedUser.id) ids.add(viewedUser.id);
    return Array.from(ids);
  }, [isGuest, callerTeams, directoryQuery.data, primaryTeamMembersQuery.data, callerId, viewedUser.id]);

  const freeBusyQuery = useFreeBusy(teammateIds, viewWindow, {
    enabled:
      !isGuest &&
      layers.team &&
      teammateIds.length > 0 &&
      (effectiveViewMode === 'day' || effectiveViewMode === 'week'),
  });

  const quickDraftOpen = useCalendarUiStore((st) => st.quickDraft !== null);
  const roomTimelineQuery = useRoomTimeline(viewWindow, {
    // A quick-create draft lists the rooms free at its time, so it needs the bookings too.
    enabled: !isGuest && (effectiveViewMode === 'rooms' || quickDraftOpen),
  });

  const mappedEvents = useMemo(
    () => (eventsQuery.data ?? []).map((ev) => mapEventResponseToView(ev, ianaTimeZone)),
    [eventsQuery.data, ianaTimeZone]
  );

  const visibleEvents = useMemo(
    () => mappedEvents.filter((ev) => layers[ev.layer]),
    [mappedEvents, layers]
  );

  const { gridStartHour, gridEndHour, foldedOffHours, onToggleFold, openFocused } = useGridHours({
    company: calSettings,
    viewedUserId: viewedUser.id,
    ianaTimeZone,
    openFocusedEventKey,
  });

  const calendarFocus = useCalendarFocus({
    effectiveViewMode,
    todayIso,
    ianaTimeZone,
    events: mappedEvents,
    eventsReady: eventsQuery.isSuccess && !eventsQuery.isFetching,
    openFocusedEventKey: openFocused,
  });

  const busyBlocks = useMemo(() => {
    if (isGuest || !layers.team || !freeBusyQuery.data) return [];
    return mapFreeBusyToBusyBlocks(freeBusyQuery.data, mappedEvents.filter((ev) => !ev.cancelledAt), ianaTimeZone);
  }, [isGuest, layers.team, freeBusyQuery.data, mappedEvents, ianaTimeZone]);

  const roomBookings = useMemo(() => {
    if (isGuest || !roomTimelineQuery.data) return [];
    return mapRoomTimelineToBookings(roomTimelineQuery.data, ianaTimeZone);
  }, [isGuest, roomTimelineQuery.data, ianaTimeZone]);

  const roomsState = roomTimelineQuery.isError ? 'error' : roomTimelineQuery.isSuccess ? 'ready' : 'loading';
  const quickCreate = { timeZone: ianaTimeZone, rooms, roomBookings, roomsState, callerTeams, calSettings, holidayByDate, onSaved: setSelectedDate } as const;

  const viewModeOptions = useMemo<SegmentedControlOption<CalendarViewMode>[]>(() => {
    const base: SegmentedControlOption<CalendarViewMode>[] = isPhone
      ? [{ value: 'week', label: 'Agenda' }, { value: 'month', label: 'Month' }]
      : [
          { value: 'day', label: 'Day' },
          { value: 'week', label: 'Week' },
          { value: 'month', label: 'Month' },
        ];
    if (!isGuest) base.push({ value: 'rooms', label: 'Rooms' });
    return base;
  }, [isGuest, isPhone]);

  const handlePrev = () => {
    if (effectiveViewMode === 'month') setSelectedDate(addMonths(selectedDate, -1));
    else if (effectiveViewMode === 'week') setSelectedDate(addDays(selectedDate, -7));
    else setSelectedDate(addDays(selectedDate, -1));
  };

  const handleNext = () => {
    if (effectiveViewMode === 'month') setSelectedDate(addMonths(selectedDate, 1));
    else if (effectiveViewMode === 'week') setSelectedDate(addDays(selectedDate, 7));
    else setSelectedDate(addDays(selectedDate, 1));
  };

  const headerTitle = useMemo(
    () => calendarTitle(effectiveViewMode, selectedDate, visibleWeekDates),
    [effectiveViewMode, selectedDate, visibleWeekDates]
  );

  const activeSecondaryTz =
    secondaryTimezone !== 'none' && secondaryTimezone !== primaryTimezone
      ? secondaryTimezone
      : null;
  const hasSecondaryTz = activeSecondaryTz !== null;
  const tzOffset = activeSecondaryTz
    ? TIMEZONE_UTC_OFFSETS[activeSecondaryTz] - TIMEZONE_UTC_OFFSETS[primaryTimezone]
    : 0;
  const formatSecondaryHour = (localHour: number) =>
    `${String((localHour + tzOffset + 24) % 24).padStart(2, '0')}:00`;
  const timeColWidth = hasSecondaryTz ? '104px' : '60px';

  const nowMinuteTick = useMinuteTick();

  const { nowHour, roomsNowLeftPct, nowAtMs } = useMemo(() => {
    void nowMinuteTick;
    const nowMs = Date.now();
    const nowHour = calendarNowInZone(nowMs, ianaTimeZone).hourFloat;
    return {
      nowHour,
      roomsNowLeftPct: (nowHour / 24) * 100,
      nowAtMs: nowMs,
    };
  }, [nowMinuteTick, ianaTimeZone]);

  const smartScheduledLabel = smartSlotByUser[callerId];

  const handleSmartSchedule = async () => {
    const viewableMeeting = meetings.find((m) => canViewMeeting(currentUser, m));
    const agenda = await loadAgenda();
    const viewableAgendaId = agenda.status === 'ok' ? agenda.agendaDocId : null;

    const attendeeIds = isGuest
      ? []
      : teammateIds.length > 0
        ? teammateIds.slice(0, 2)
        : users
            .filter((u) => u.id !== callerId && u.orgRole !== 'guest')
            .slice(0, 1)
            .map((u) => u.id);

    const candidateDates = fullWeekDates.filter(
      (iso) => calSettings.workingDays.includes(getWeekday(iso)) && !holidayByDate.has(iso)
    );
    const orderedCandidates = [
      ...candidateDates.filter((iso) => iso >= todayIso),
      ...candidateDates.filter((iso) => iso < todayIso),
    ];

    const preferredHours = [...workHours].sort((a, b) => {
      const score = (h: number) => (h === 14 ? 0 : h === 15 ? 1 : h >= 10 && h <= 16 ? 2 : 3);
      return score(a) - score(b) || a - b;
    });

    // The slot search covers the whole week whatever the view, so it reads the week's data.
    const weekWindow = buildViewWindow('week', selectedDate, fullWeekDates, [], ianaTimeZone);
    let chosenSlot: ReturnType<typeof pickSmartSlot>;
    try {
      const weekEvents = await calendarQueryClient.fetchQuery({
        queryKey: calKeys.events(sessionEpoch, weekWindow.fromAt, weekWindow.toAt, false),
        queryFn: ({ signal }) => listEvents(calendarTransport, weekWindow, signal),
      });
      // Guests never call room or free/busy endpoints; the server forbids them.
      let attendeeBusy: SmartBusyInterval[] = [];
      let roomTimeline: SmartRoomTimelineEntry[] = [];
      if (!isGuest) {
        if (attendeeIds.length > 0) {
          const entries = await calendarQueryClient.fetchQuery({
            queryKey: calKeys.freeBusy(sessionEpoch, attendeeIds, weekWindow.fromAt, weekWindow.toAt),
            queryFn: ({ signal }) =>
              freeBusy(calendarTransport, { userIds: attendeeIds, ...weekWindow }, signal),
          });
          attendeeBusy = entries.flatMap((entry) =>
            entry.busy.map((row) => ({ startAt: row.startAt, endAt: row.endAt }))
          );
        }
        const timeline = await calendarQueryClient.fetchQuery({
          queryKey: calKeys.timeline(sessionEpoch, weekWindow.fromAt, weekWindow.toAt),
          queryFn: ({ signal }) => listRoomTimeline(calendarTransport, weekWindow, signal),
        });
        roomTimeline = timeline.map((entry) => ({
          roomId: entry.roomId,
          startAt: entry.startAt,
          endAt: entry.endAt,
        }));
      }

      const callerBusy = weekEvents
        .map((ev) => mapEventResponseToView(ev, ianaTimeZone))
        .filter((ev) => !ev.isAllDay && !ev.cancelledAt)
        .map((ev) => ({ startAt: ev.startAt, endAt: ev.endAt }));

      chosenSlot = pickSmartSlot({
        orderedCandidates,
        preferredHours,
        workStartHour: calSettings.workStartHour,
        workEndHour: calSettings.workEndHour,
        ianaTimeZone,
        callerBusy,
        attendeeBusy,
        roomTimeline,
        rooms: isGuest ? [] : rooms,
      });
    } catch (err) {
      showToast('Smart Schedule failed', formatMutationError(err), 'info');
      return;
    }

    if (!chosenSlot) {
      showToast('No open smart slot found', 'All working hours in this week have conflicts.', 'info');
      return;
    }

    const useTeamLayer = !isGuest && callerTeams.length > 0;
    try {
      await createEventMutation.mutateAsync({
        title: isGuest
          ? 'Copilot Smart Slot: External Partner Sync'
          : `Copilot Smart Slot: ${currentUser.departmentName} Sync`,
        layer: useTeamLayer ? 'team' : 'personal',
        teamId: useTeamLayer ? callerTeams[0].id : null,
        isAllDay: false,
        startLocal: buildStartLocal(chosenSlot.date, chosenSlot.startHour),
        timeZone: ianaTimeZone,
        durationMinutes: 60,
        roomId: chosenSlot.room?.id ?? null,
        location: chosenSlot.room ? `${chosenSlot.room.name} (${chosenSlot.room.floor})` : 'Video Meeting',
        conference: viewableMeeting ? { provider: 'achilles', meetingId: viewableMeeting.id } : null,
        agendaDocId: viewableAgendaId,
        attendeeIds,
        color: 'sky',
      });
      setSelectedDate(chosenSlot.date);
      const label = `${formatShortDate(chosenSlot.date)} · ${formatHour(chosenSlot.startHour)}`;
      setSmartSlotByUser((prev) => ({ ...prev, [callerId]: label }));
      if (agenda.status === 'error') {
        showToast(
          'Couldn’t load your files.',
          'Smart Schedule created the event without an agenda doc.',
          'info'
        );
      } else if (agenda.status === 'empty') {
        showToast(
          'No agenda doc available',
          'The smart slot was created without an agenda doc.',
          'info'
        );
      }
    } catch (err) {
      showToast('Smart Schedule failed', formatMutationError(err), 'info');
    }
  };

  const handleOpenCreate = (prefill?: Parameters<typeof openCreateEventModal>[0]) => {
    setEditingEvent(null);
    openCreateEventModal(prefill);
  };

  const handleEditEvent = (ev: CalendarViewEvent) => {
    setEditingEvent(ev);
    setCreateEventModalOpen(true);
  };

  return (
    <div className="h-full flex flex-col bg-background">
      <CalendarHeader
        headerTitle={headerTitle}
        weekNumber={effectiveViewMode === 'week' ? shownWeekNumber(fullWeekDates, selectedDate) : undefined}
        todayIso={todayIso}
        effectiveViewMode={effectiveViewMode}
        viewModeOptions={viewModeOptions}
        smartScheduledLabel={smartScheduledLabel}
        onPrev={handlePrev}
        // Today clears the pick ('' = follow the zone's today), so the day follows midnight again.
        onToday={() => {
          setSelectedDate('');
          setTodayRequest((n) => n + 1);
        }}
        onNext={handleNext}
        onViewModeChange={setViewMode}
        onSmartSchedule={() => void handleSmartSchedule()}
        onNewEvent={() => handleOpenCreate({ date: selectedDate })}
        viewedUser={viewedUser.id ? { name: viewedUser.name } : null}
        onClearViewedUser={viewedUser.clear}
        focusUnavailable={calendarFocus.unavailable}
        onDismissFocusUnavailable={calendarFocus.dismissUnavailable}
      />

      <CalendarWorkLayer
        selectedDate={selectedDate}
        viewMode={effectiveViewMode}
        visibleDates={
          effectiveViewMode === 'month'
            ? monthGridCells.map((cell) => cell.iso)
            : effectiveViewMode === 'week'
              ? visibleWeekDates
              : [selectedDate]
        }
      />

      {effectiveViewMode === 'month' && (
        <CalendarMonthView
          selectedDate={selectedDate}
          todayIso={todayIso}
          weekStartsOn={calSettings.weekStartsOn}
          workingDays={calSettings.workingDays}
          monthGridCells={monthGridCells}
          holidayByDate={holidayByDate}
          events={visibleEvents}
          roomById={roomById}
          selectedEventKey={selectedEventKey}
          onSelectEventKey={setSelectedEventKey}
          onSelectDay={(iso) => {
            setSelectedDate(iso);
            setViewMode('day');
          }}
          onPickDay={setSelectedDate}
          onOpenCreateModal={handleOpenCreate}
          onEditEvent={handleEditEvent}
        />
      )}

      {effectiveViewMode === 'week' && isPhone && (
        <CalendarPhoneAgenda
          weekDates={fullWeekDates}
          selectedDate={selectedDate}
          todayIso={todayIso}
          timeZone={ianaTimeZone}
          weekStartsOn={calSettings.weekStartsOn}
          workingDays={calSettings.workingDays}
          holidayByDate={holidayByDate}
          events={visibleEvents}
          busyBlocks={busyBlocks}
          roomById={roomById}
          nowAtMs={nowAtMs}
          selectedEventKey={selectedEventKey}
          onSelectEventKey={setSelectedEventKey}
          focusRequest={focusRequest}
          onPickDate={setSelectedDate}
          onOpenCreateModal={handleOpenCreate}
          onEditEvent={handleEditEvent}
          todayRequest={todayRequest}
        />
      )}

      {effectiveViewMode === 'week' && !isPhone && (
        <CalendarWeekView
          visibleWeekDates={visibleWeekDates}
          selectedDate={selectedDate}
          todayIso={todayIso}
          timeZone={ianaTimeZone}
          workStartHour={gridStartHour}
          workEndHour={gridEndHour}
          workingDays={calSettings.workingDays}
          showNonWorkingDays={showNonWorkingDays}
          holidayByDate={holidayByDate}
          events={visibleEvents}
          busyBlocks={busyBlocks}
          roomById={roomById}
          primaryTimezone={primaryTimezone}
          secondaryTimezone={secondaryTimezone}
          timeColWidth={timeColWidth}
          hasSecondaryTz={hasSecondaryTz}
          formatSecondaryHour={formatSecondaryHour}
          nowHour={nowHour}
          foldedOffHours={foldedOffHours}
          onToggleFold={onToggleFold}
          selectedEventKey={selectedEventKey}
          onSelectEventKey={setSelectedEventKey}
          focusRequest={focusRequest}
          onPrimaryTimezoneChange={setPrimaryTimezone}
          onSecondaryTimezoneChange={setSecondaryTimezone}
          onSelectDay={(iso) => {
            setSelectedDate(iso);
            setViewMode('day');
          }}
          onOpenCreateModal={handleOpenCreate}
          quickCreate={quickCreate}
          onEditEvent={handleEditEvent}
        />
      )}

      {effectiveViewMode === 'day' && (
        <CalendarDayView
          selectedDate={selectedDate}
          todayIso={todayIso}
          timeZone={ianaTimeZone}
          workStartHour={gridStartHour}
          workEndHour={gridEndHour}
          workingDays={calSettings.workingDays}
          holidayByDate={holidayByDate}
          events={visibleEvents}
          busyBlocks={busyBlocks}
          roomById={roomById}
          primaryTimezone={primaryTimezone}
          secondaryTimezone={secondaryTimezone}
          timeColWidth={timeColWidth}
          hasSecondaryTz={hasSecondaryTz}
          formatSecondaryHour={formatSecondaryHour}
          nowHour={nowHour}
          foldedOffHours={foldedOffHours}
          onToggleFold={onToggleFold}
          selectedEventKey={selectedEventKey}
          onSelectEventKey={setSelectedEventKey}
          focusRequest={focusRequest}
          onPrimaryTimezoneChange={setPrimaryTimezone}
          onSecondaryTimezoneChange={setSecondaryTimezone}
          onOpenCreateModal={handleOpenCreate}
          quickCreate={quickCreate}
          onEditEvent={handleEditEvent}
        />
      )}

      {effectiveViewMode === 'rooms' && !isGuest && (
        <CalendarRoomsView
          selectedDate={selectedDate}
          todayIso={todayIso}
          workStartHour={calSettings.workStartHour}
          workEndHour={calSettings.workEndHour}
          rooms={rooms}
          roomById={roomById}
          roomBookings={roomBookings}
          events={mappedEvents}
          viewerTimeZone={ianaTimeZone}
          holidayByDate={holidayByDate}
          roomsNowLeftPct={roomsNowLeftPct}
          nowAtMs={nowAtMs}
          selectedEventKey={selectedEventKey}
          onSelectEventKey={setSelectedEventKey}
          focusRequest={focusRequest}
          onOpenCreateModal={handleOpenCreate}
          onEditEvent={handleEditEvent}
        />
      )}

      <EventFormModal
        open={createEventModalOpen}
        onOpenChange={(open) => {
          setCreateEventModalOpen(open);
          if (!open) setEditingEvent(null);
        }}
        editingEvent={editingEvent}
        prefill={createEventPrefill}
        selectedDate={selectedDate}
        ianaTimeZone={ianaTimeZone}
        calSettings={calSettings}
        holidayByDate={holidayByDate}
        rooms={rooms}
        callerTeams={callerTeams}
        isGuest={isGuest}
        onSaved={(targetDate) => setSelectedDate(targetDate)}
      />
    </div>
  );
};
