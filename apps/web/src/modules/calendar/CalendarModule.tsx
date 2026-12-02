import React, { useEffect, useMemo, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import NumberFlow from '@number-flow/react';
import {
  AlertTriangle,
  Building2,
  Calendar as CalendarIcon,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  FileText,
  Lock,
  MapPin,
  Plus,
  Sparkles,
  Users,
  Video,
  X,
} from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import type {
  CalendarEvent,
  CalendarLayer,
  CalendarViewMode,
  CompanyHoliday,
  MeetingRoom,
} from '../../types/achilles';
import {
  canViewAsset,
  canViewMeeting,
  getCalendarEventVisibility,
  getCollaboratorIdsForGuest,
  isTeamMember,
  type CalendarEventVisibility,
} from '../../lib/permissions';
import {
  DURATION_OPTIONS,
  PRIMARY_TIMEZONE_OPTIONS,
  TIMEZONE_UTC_OFFSETS,
  addDays,
  addMonths,
  clampEventSlot,
  formatDayHeader,
  formatHour,
  formatMonthYear,
  formatShortDate,
  formatWeekRange,
  getHoursRange,
  getMonthGridDates,
  getRoomConflicts,
  getSecondaryTimezoneChoices,
  getStartTimeOptions,
  getTimezoneGmtLabel,
  getTimezoneShortLabel,
  getTodayIso,
  getWeekDates,
  getWeekday,
  hasTimeOverlap,
  parseIsoDate,
  type TimezoneId,
} from '../../lib/schedule';
import { Button } from '../../components/ui/button';
import { DatePicker } from '../../components/ui/date-picker';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { SegmentedControl, type SegmentedControlOption } from '../../components/ui/SegmentedControl';
import { Select, type SelectOption } from '../../components/ui/select';
import { Switch } from '../../components/ui/switch';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';

const HOUR_HEIGHT = 72;
const WEEKDAYS_MON_FIRST = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
const WEEKDAYS_SUN_FIRST = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

const COLOR_STYLES: Record<CalendarEvent['color'], string> = {
  blue: 'bg-primary/[0.08] border-primary/25 text-foreground hover:border-primary/45',
  emerald: 'bg-emerald-500/[0.08] border-emerald-500/25 text-foreground hover:border-emerald-500/45',
  amber: 'bg-amber-500/[0.08] border-amber-500/25 text-foreground hover:border-amber-500/45',
  sky: 'bg-sky-500/[0.08] border-sky-500/25 text-foreground hover:border-sky-500/45',
};

const COLOR_BAR: Record<CalendarEvent['color'], string> = {
  blue: 'bg-primary',
  emerald: 'bg-emerald-500',
  amber: 'bg-amber-500',
  sky: 'bg-sky-500',
};

const MONTH_PILL_STYLES: Record<CalendarEvent['color'], string> = {
  blue: 'bg-primary/[0.09] border-primary/20 text-foreground hover:border-primary/45',
  emerald: 'bg-emerald-500/[0.09] border-emerald-500/25 text-foreground hover:border-emerald-500/45',
  amber: 'bg-amber-500/[0.09] border-amber-500/25 text-foreground hover:border-amber-500/45',
  sky: 'bg-sky-500/[0.09] border-sky-500/25 text-foreground hover:border-sky-500/45',
};

const LAYER_COLOR_MAP: Record<CalendarLayer, CalendarEvent['color']> = {
  personal: 'emerald',
  team: 'blue',
  rooms: 'amber',
};

type CapacityFilter = 'any' | '4' | '6' | '10';

const CAPACITY_FILTER_OPTIONS: { value: CapacityFilter; label: string; minSeats: number }[] = [
  { value: 'any', label: 'Any', minSeats: 0 },
  { value: '4', label: '4+', minSeats: 4 },
  { value: '6', label: '6+', minSeats: 6 },
  { value: '10', label: '10+ seats', minSeats: 10 },
];

interface VisibleEventItem {
  event: CalendarEvent;
  visibility: CalendarEventVisibility;
}

export const CalendarModule: React.FC = () => {
  const {
    organization,
    meetingRooms,
    calendarEvents,
    calendarLayers,
    primaryTimezone,
    setPrimaryTimezone,
    secondaryTimezone,
    setSecondaryTimezone,
    calendarSelectedDate,
    setCalendarSelectedDate,
    calendarViewMode,
    setCalendarViewMode,
    calendarShowNonWorkingDays,
    addCalendarEvent,
    createMeeting,
    createEventModalOpen,
    setCreateEventModalOpen,
    createEventPrefill,
    openCreateEventModal,
    openWorkspaceAsset,
    setActiveModule,
    setActiveMeetingId,
    currentUser,
    users,
    teams,
    channels,
    projects,
    meetings,
    assets,
    spaces,
    showToast,
    getUserById,
  } = useAchilles();

  const [selectedEventKey, setSelectedEventKey] = useState<string | null>(null);
  const [smartSlotByUser, setSmartSlotByUser] = useState<Record<string, string>>({});
  const [capacityFilter, setCapacityFilter] = useState<CapacityFilter>('any');
  const [equipmentFilter, setEquipmentFilter] = useState<string>('all');

  // + New Event dialog state
  const [eventTitle, setEventTitle] = useState('');
  const [eventDate, setEventDate] = useState<string>(() => calendarSelectedDate || getTodayIso());
  const [eventStartHour, setEventStartHour] = useState<string>('10');
  const [eventDuration, setEventDuration] = useState<string>('1');
  const [eventLayer, setEventLayer] = useState<CalendarLayer>('team');
  const [eventRoomId, setEventRoomId] = useState<string>('');
  const [eventLocation, setEventLocation] = useState('');
  const [eventAttendeeIds, setEventAttendeeIds] = useState<string[]>([]);
  const [addVideoRoom, setAddVideoRoom] = useState(false);

  const isGuest = currentUser.orgRole === 'guest';
  const effectiveViewMode: CalendarViewMode =
    isGuest && calendarViewMode === 'rooms' ? 'week' : calendarViewMode;

  const calSettings = organization.calendarSettings;
  const hours = useMemo(
    () => getHoursRange(calSettings.workStartHour, calSettings.workEndHour),
    [calSettings.workStartHour, calSettings.workEndHour]
  );
  const maxGridHeight = Math.max(1, hours.length) * HOUR_HEIGHT;
  const todayIso = getTodayIso();

  const holidayByDate = useMemo(() => {
    const map = new Map<string, CompanyHoliday>();
    for (const h of calSettings.holidays) {
      map.set(h.date, h);
    }
    return map;
  }, [calSettings.holidays]);

  const roomById = useMemo(() => {
    const map = new Map<string, MeetingRoom>();
    for (const r of meetingRooms) {
      map.set(r.id, r);
    }
    return map;
  }, [meetingRooms]);

  const startTimeOptions = useMemo<SelectOption<string>[]>(
    () => getStartTimeOptions(calSettings.workStartHour, calSettings.workEndHour),
    [calSettings.workStartHour, calSettings.workEndHour]
  );

  // Sync + New Event form whenever opened
  useEffect(() => {
    if (!createEventModalOpen) return;

    const initialDate = createEventPrefill?.date || calendarSelectedDate || todayIso;
    const rawStart =
      typeof createEventPrefill?.startHour === 'number'
        ? createEventPrefill.startHour
        : Math.min(Math.max(calSettings.workStartHour, 10), calSettings.workEndHour - 1);
    const clamped = clampEventSlot(
      rawStart,
      1,
      calSettings.workStartHour,
      calSettings.workEndHour
    );
    const preferredRoomId =
      !isGuest && createEventPrefill?.roomId && roomById.has(createEventPrefill.roomId)
        ? createEventPrefill.roomId
        : '';

    setEventTitle('');
    setEventDate(initialDate);
    setEventStartHour(String(clamped.startHour));
    setEventDuration(String(clamped.durationHours));
    setEventRoomId(preferredRoomId);
    setEventLayer(preferredRoomId ? 'rooms' : 'team');
    setEventLocation('');
    setEventAttendeeIds([]);
    setAddVideoRoom(false);
  }, [
    createEventModalOpen,
    createEventPrefill,
    calendarSelectedDate,
    todayIso,
    calSettings.workStartHour,
    calSettings.workEndHour,
    isGuest,
    roomById,
  ]);

  const availableDurationOptions = useMemo<SelectOption<string>[]>(() => {
    const startNum = Number(eventStartHour);
    const safeStart = Number.isFinite(startNum) ? startNum : calSettings.workStartHour;
    const maxDuration = Math.max(0.5, calSettings.workEndHour - safeStart);
    const filtered = DURATION_OPTIONS.filter((opt) => Number(opt.value) <= maxDuration);
    return filtered.length > 0 ? filtered : [DURATION_OPTIONS[0]];
  }, [eventStartHour, calSettings.workStartHour, calSettings.workEndHour]);

  const handleStartHourChange = (nextStart: string) => {
    setEventStartHour(nextStart);
    const startNum = Number(nextStart);
    const safeStart = Number.isFinite(startNum) ? startNum : calSettings.workStartHour;
    const maxDuration = Math.max(0.5, calSettings.workEndHour - safeStart);
    if (Number(eventDuration) > maxDuration) {
      const fallback = [...DURATION_OPTIONS]
        .reverse()
        .find((opt) => Number(opt.value) <= maxDuration);
      setEventDuration(fallback ? fallback.value : '0.5');
    }
  };

  const layerOptions = useMemo<SelectOption<CalendarLayer>[]>(() => {
    const base: SelectOption<CalendarLayer>[] = [
      { value: 'personal', label: 'Personal' },
      { value: 'team', label: isGuest ? 'Shared Sync' : 'Team Sync' },
    ];
    if (!isGuest) {
      base.push({ value: 'rooms', label: 'Meeting Rooms' });
    }
    return base;
  }, [isGuest]);

  const viewModeOptions = useMemo<SegmentedControlOption<CalendarViewMode>[]>(() => {
    const base: SegmentedControlOption<CalendarViewMode>[] = [
      { value: 'day', label: 'Day' },
      { value: 'week', label: 'Week' },
      { value: 'month', label: 'Month' },
    ];
    if (!isGuest) {
      base.push({ value: 'rooms', label: 'Rooms' });
    }
    return base;
  }, [isGuest]);

  const permittedAttendees = useMemo(() => {
    if (isGuest) {
      const collabIds = getCollaboratorIdsForGuest(
        currentUser,
        channels,
        projects,
        spaces,
        teams
      );
      return users.filter((u) => u.id !== currentUser.id && collabIds.has(u.id));
    }
    return users.filter((u) => u.id !== currentUser.id);
  }, [isGuest, currentUser, channels, projects, spaces, teams, users]);

  const userTeams = useMemo(
    () => teams.filter((t) => isTeamMember(currentUser.id, t)),
    [teams, currentUser.id]
  );

  const getPrimaryTeammateName = (ev: CalendarEvent) => {
    const sharedAttendee = ev.attendeeIds.find((uid) =>
      userTeams.some((t) => isTeamMember(uid, t))
    );
    return sharedAttendee ? getUserById(sharedAttendee).name : 'Teammate';
  };

  const visibleEvents = useMemo<VisibleEventItem[]>(() => {
    return calendarEvents
      .map((e) => ({
        event: e,
        visibility: getCalendarEventVisibility(currentUser, e, teams),
      }))
      .filter(({ event, visibility }) => {
        if (visibility === 'hidden') return false;
        if (visibility === 'busy') return calendarLayers.team;
        return calendarLayers[event.layer];
      });
  }, [calendarEvents, currentUser, teams, calendarLayers]);

  // Week dates calculation
  const fullWeekDates = useMemo(
    () => getWeekDates(calendarSelectedDate, calSettings.weekStartsOn),
    [calendarSelectedDate, calSettings.weekStartsOn]
  );

  const visibleWeekDates = useMemo(() => {
    if (calendarShowNonWorkingDays) return fullWeekDates;
    const workingOnly = fullWeekDates.filter((iso) =>
      calSettings.workingDays.includes(getWeekday(iso))
    );
    return workingOnly.length > 0 ? workingOnly : fullWeekDates;
  }, [fullWeekDates, calendarShowNonWorkingDays, calSettings.workingDays]);

  // Month grid calculation
  const parsedSelectedDate = useMemo(
    () => parseIsoDate(calendarSelectedDate),
    [calendarSelectedDate]
  );
  const monthGridCells = useMemo(
    () =>
      getMonthGridDates(
        parsedSelectedDate.getFullYear(),
        parsedSelectedDate.getMonth(),
        calSettings.weekStartsOn
      ),
    [parsedSelectedDate, calSettings.weekStartsOn]
  );

  const monthWeekdayLabels =
    calSettings.weekStartsOn === 1 ? WEEKDAYS_MON_FIRST : WEEKDAYS_SUN_FIRST;

  // Header navigation
  const handlePrev = () => {
    if (effectiveViewMode === 'month') {
      setCalendarSelectedDate(addMonths(calendarSelectedDate, -1));
    } else if (effectiveViewMode === 'week') {
      setCalendarSelectedDate(addDays(calendarSelectedDate, -7));
    } else {
      setCalendarSelectedDate(addDays(calendarSelectedDate, -1));
    }
  };

  const handleNext = () => {
    if (effectiveViewMode === 'month') {
      setCalendarSelectedDate(addMonths(calendarSelectedDate, 1));
    } else if (effectiveViewMode === 'week') {
      setCalendarSelectedDate(addDays(calendarSelectedDate, 7));
    } else {
      setCalendarSelectedDate(addDays(calendarSelectedDate, 1));
    }
  };

  const headerTitle = useMemo(() => {
    if (effectiveViewMode === 'month') {
      return formatMonthYear(calendarSelectedDate);
    }
    if (effectiveViewMode === 'week') {
      return formatWeekRange(visibleWeekDates);
    }
    if (effectiveViewMode === 'rooms') {
      return `Meeting Rooms · ${formatShortDate(calendarSelectedDate)}`;
    }
    return formatShortDate(calendarSelectedDate);
  }, [effectiveViewMode, calendarSelectedDate, visibleWeekDates]);

  const activeSecondaryTz =
    secondaryTimezone !== 'none' && secondaryTimezone !== primaryTimezone
      ? secondaryTimezone
      : null;
  const hasSecondaryTz = activeSecondaryTz !== null;
  const primaryTzShort = getTimezoneShortLabel(primaryTimezone);
  const primaryTzGmt = getTimezoneGmtLabel(primaryTimezone);
  const secondaryTzShort = activeSecondaryTz ? getTimezoneShortLabel(activeSecondaryTz) : null;
  const secondaryTzGmt = activeSecondaryTz ? getTimezoneGmtLabel(activeSecondaryTz) : null;
  const sameGmtOffset = Boolean(activeSecondaryTz && secondaryTzGmt === primaryTzGmt);
  const primaryAxisLabel = sameGmtOffset ? primaryTzShort : primaryTzGmt;
  const secondaryAxisLabel = activeSecondaryTz
    ? sameGmtOffset
      ? secondaryTzShort
      : secondaryTzGmt
    : null;
  const tzOffset = activeSecondaryTz
    ? TIMEZONE_UTC_OFFSETS[activeSecondaryTz] - TIMEZONE_UTC_OFFSETS[primaryTimezone]
    : 0;
  const formatSecondaryHour = (localHour: number) => {
    const h = (localHour + tzOffset + 24) % 24;
    return `${String(h).padStart(2, '0')}:00`;
  };
  const timeColWidth = hasSecondaryTz ? '104px' : '60px';

  const secondaryTimezoneChoices = useMemo(
    () => getSecondaryTimezoneChoices(primaryTimezone),
    [primaryTimezone]
  );

  const handleToggleSecondaryTimezone = (enabled: boolean) => {
    if (!enabled) {
      setSecondaryTimezone('none');
      return;
    }
    const defaultSecondary: TimezoneId =
      primaryTimezone === 'UTC (GMT+0)' ? 'WIB (GMT+7)' : 'UTC (GMT+0)';
    setSecondaryTimezone(defaultSecondary);
  };

  const renderTimezoneHeaderCell = () => (
    <div className="px-1.5 pb-1.5 pt-2 border-r border-border flex items-end justify-end">
      <Popover.Root>
        <Popover.Trigger
          type="button"
          title={
            hasSecondaryTz && activeSecondaryTz
              ? `Time zones: ${primaryTimezone} & ${activeSecondaryTz} — click to configure`
              : `Time zone: ${primaryTimezone} — click to configure`
          }
          aria-label="Configure calendar time zone"
          className={`w-full rounded px-1 py-0.5 flex items-center text-[10px] font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-[background-color,color] duration-150 cursor-pointer tabular-nums ${
            hasSecondaryTz ? 'justify-between gap-1' : 'justify-end'
          }`}
        >
          {hasSecondaryTz && secondaryAxisLabel && (
            <span className="opacity-75 truncate">{secondaryAxisLabel}</span>
          )}
          <span className="truncate">{primaryAxisLabel}</span>
        </Popover.Trigger>

        <Popover.Portal>
          <Popover.Positioner side="bottom" align="start" sideOffset={6} className="z-50">
            <Popover.Popup className="w-64 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-3.5 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96] space-y-3">
              <div>
                <p className="text-xs font-semibold text-foreground">Time Zone</p>
                <p className="text-[11px] text-muted-foreground mt-0.5">
                  Default is WIB (GMT+7). Secondary axis is optional.
                </p>
              </div>

              <div className="space-y-1">
                <span className="text-[11px] font-medium text-muted-foreground">
                  Primary time zone
                </span>
                <Select
                  value={primaryTimezone}
                  onValueChange={setPrimaryTimezone}
                  options={PRIMARY_TIMEZONE_OPTIONS}
                  size="sm"
                  className="w-full"
                  aria-label="Primary time zone"
                />
              </div>

              <div className="pt-2.5 border-t border-border space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">Secondary time zone</span>
                  <Switch
                    checked={hasSecondaryTz}
                    onCheckedChange={handleToggleSecondaryTimezone}
                    aria-label="Display secondary time zone"
                  />
                </div>
                {hasSecondaryTz && activeSecondaryTz && (
                  <Select
                    value={activeSecondaryTz}
                    onValueChange={setSecondaryTimezone}
                    options={secondaryTimezoneChoices}
                    size="sm"
                    className="w-full"
                    aria-label="Secondary time zone"
                  />
                )}
              </div>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );

  // Live current time indicator position
  const [nowMinuteTick, setNowMinuteTick] = useState(() => Math.floor(Date.now() / 60_000));
  useEffect(() => {
    const id = window.setInterval(() => {
      setNowMinuteTick(Math.floor(Date.now() / 60_000));
    }, 60_000);
    return () => window.clearInterval(id);
  }, []);

  const { nowIndicatorTopPx, roomsNowLeftPct, currentHourFloat } = useMemo(() => {
    void nowMinuteTick;
    const now = new Date();
    const nowHour = now.getHours() + now.getMinutes() / 60;
    if (nowHour < calSettings.workStartHour || nowHour > calSettings.workEndHour) {
      return {
        nowIndicatorTopPx: null,
        roomsNowLeftPct: null,
        currentHourFloat: nowHour,
      };
    }
    const totalHours = Math.max(1, hours.length);
    return {
      nowIndicatorTopPx: (nowHour - calSettings.workStartHour) * HOUR_HEIGHT,
      roomsNowLeftPct: ((nowHour - calSettings.workStartHour) / totalHours) * 100,
      currentHourFloat: nowHour,
    };
  }, [calSettings.workStartHour, calSettings.workEndHour, hours.length, nowMinuteTick]);

  // Copilot Smart Schedule
  const smartScheduledLabel = smartSlotByUser[currentUser.id];

  const handleSmartSchedule = () => {
    const viewableMeeting = meetings.find((m) => canViewMeeting(currentUser, m));
    const viewableAgenda = assets.find(
      (a) => a.type === 'doc' && canViewAsset(currentUser, a, spaces, teams)
    );

    let attendeeIds: string[];
    if (isGuest) {
      const collaborators = Array.from(
        getCollaboratorIdsForGuest(currentUser, channels, projects, spaces, teams)
      );
      const primaryContact = collaborators[0];
      attendeeIds = primaryContact ? [currentUser.id, primaryContact] : [currentUser.id];
    } else {
      const teammateIds = Array.from(
        new Set(userTeams.flatMap((t) => [t.leadId, ...t.memberIds]))
      )
        .filter((id) => id !== currentUser.id)
        .slice(0, 2);
      const fallbackPeer = users.find((u) => u.id !== currentUser.id && u.orgRole !== 'guest');
      attendeeIds =
        teammateIds.length > 0
          ? Array.from(new Set([currentUser.id, ...teammateIds]))
          : fallbackPeer
            ? [currentUser.id, fallbackPeer.id]
            : [currentUser.id];
    }

    // Search working, non-holiday days in current week (preferring >= todayIso / selectedDate)
    const candidateDates = fullWeekDates.filter((iso) => {
      const isWorking = calSettings.workingDays.includes(getWeekday(iso));
      return isWorking && !holidayByDate.has(iso);
    });
    const orderedCandidates = [
      ...candidateDates.filter((iso) => iso >= todayIso),
      ...candidateDates.filter((iso) => iso < todayIso),
    ];

    // Prefer afternoon hours (e.g., 14:00, 15:00, 11:00, ...) then remaining hours
    const preferredHours = [...hours].sort((a, b) => {
      const score = (h: number) => (h === 14 ? 0 : h === 15 ? 1 : h >= 10 && h <= 16 ? 2 : 3);
      return score(a) - score(b) || a - b;
    });

    let chosenSlot: { date: string; startHour: number; room?: MeetingRoom } | null = null;

    for (const dateIso of orderedCandidates) {
      for (const h of preferredHours) {
        if (h + 1 > calSettings.workEndHour) continue;
        const attendeeBusy = calendarEvents.some(
          (ev) =>
            ev.date === dateIso &&
            ev.attendeeIds.some((uid) => attendeeIds.includes(uid)) &&
            hasTimeOverlap(h, 1, ev.startHour, ev.durationHours)
        );
        if (attendeeBusy) continue;

        const freeRoom = !isGuest
          ? meetingRooms.find(
              (r) => getRoomConflicts(calendarEvents, r.id, dateIso, h, 1).length === 0
            )
          : undefined;

        if (!isGuest && meetingRooms.length > 0 && !freeRoom) {
          // Prefer a slot that also has a free room, but keep searching first
          continue;
        }

        chosenSlot = { date: dateIso, startHour: h, room: freeRoom };
        break;
      }
      if (chosenSlot) break;
    }

    // Fallback pass: allow personal/video slot without physical room if all rooms were busy
    if (!chosenSlot) {
      for (const dateIso of orderedCandidates) {
        for (const h of preferredHours) {
          if (h + 1 > calSettings.workEndHour) continue;
          const attendeeBusy = calendarEvents.some(
            (ev) =>
              ev.date === dateIso &&
              ev.attendeeIds.includes(currentUser.id) &&
              hasTimeOverlap(h, 1, ev.startHour, ev.durationHours)
          );
          if (!attendeeBusy) {
            chosenSlot = { date: dateIso, startHour: h };
            break;
          }
        }
        if (chosenSlot) break;
      }
    }

    if (!chosenSlot) {
      showToast(
        'No open smart slot found',
        'All working hours in this week have existing conflicts.',
        'info'
      );
      return;
    }

    const ok = addCalendarEvent({
      title: isGuest
        ? 'Copilot Smart Slot: External Partner Sync'
        : `Copilot Smart Slot: ${currentUser.departmentName} Sync`,
      layer: 'team',
      date: chosenSlot.date,
      startHour: chosenSlot.startHour,
      durationHours: 1,
      roomId: chosenSlot.room?.id,
      location: chosenSlot.room
        ? `${chosenSlot.room.name} (${chosenSlot.room.floor}) · Auto-booked`
        : isGuest
          ? 'External Video Room · Auto-booked'
          : 'Video Meeting · Auto-booked',
      meetingId: viewableMeeting?.id,
      agendaDocId: viewableAgenda?.id,
      attendeeIds,
      color: 'sky',
      isAiScheduled: true,
    });

    if (ok) {
      setCalendarSelectedDate(chosenSlot.date);
      const label = `${formatShortDate(chosenSlot.date)} · ${formatHour(chosenSlot.startHour)}`;
      setSmartSlotByUser((prev) => ({ ...prev, [currentUser.id]: label }));
    }
  };

  // Room conflict inspection inside New Event modal
  const parsedEventStart = Number(eventStartHour);
  const parsedEventDuration = Number(eventDuration);
  const modalClampedSlot = useMemo(
    () =>
      clampEventSlot(
        parsedEventStart,
        parsedEventDuration,
        calSettings.workStartHour,
        calSettings.workEndHour
      ),
    [parsedEventStart, parsedEventDuration, calSettings.workStartHour, calSettings.workEndHour]
  );

  const roomStatuses = useMemo(() => {
    return meetingRooms.map((room) => {
      const conflicts = getRoomConflicts(
        calendarEvents,
        room.id,
        eventDate,
        modalClampedSlot.startHour,
        modalClampedSlot.durationHours
      );
      return { room, conflicts };
    });
  }, [meetingRooms, calendarEvents, eventDate, modalClampedSlot]);

  const selectedRoomStatus = useMemo(
    () => roomStatuses.find((entry) => entry.room.id === eventRoomId),
    [roomStatuses, eventRoomId]
  );

  const selectedDateHoliday = holidayByDate.get(eventDate);
  const selectedDateIsWorking = calSettings.workingDays.includes(getWeekday(eventDate));

  const toggleAttendee = (uid: string) => {
    setEventAttendeeIds((prev) =>
      prev.includes(uid) ? prev.filter((id) => id !== uid) : [...prev, uid]
    );
  };

  const handleCreateEvent = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = eventTitle.trim();
    if (!trimmed) return;

    const safeLayer: CalendarLayer =
      isGuest && eventLayer === 'rooms' ? 'personal' : eventLayer;
    const resolvedRoomId = !isGuest && eventRoomId ? eventRoomId : undefined;
    const attendeeIds = Array.from(new Set([currentUser.id, ...eventAttendeeIds]));

    // Check room conflict before creating a linked MeetingRecord so we never orphan a meeting
    if (resolvedRoomId) {
      const conflicts = getRoomConflicts(
        calendarEvents,
        resolvedRoomId,
        eventDate,
        modalClampedSlot.startHour,
        modalClampedSlot.durationHours
      );
      if (conflicts.length > 0) {
        addCalendarEvent({
          title: trimmed,
          layer: safeLayer,
          date: eventDate,
          startHour: modalClampedSlot.startHour,
          durationHours: modalClampedSlot.durationHours,
          roomId: resolvedRoomId,
          location: eventLocation.trim() || undefined,
          attendeeIds,
          color: LAYER_COLOR_MAP[safeLayer],
        });
        return;
      }
    }

    let linkedMeetingId: string | undefined;
    if (addVideoRoom && !isGuest) {
      const createdMeeting = createMeeting({
        title: trimmed,
        status: 'upcoming',
        timeLabel: `${formatShortDate(eventDate)} · ${formatHour(modalClampedSlot.startHour)}`,
        participantIds: attendeeIds,
        addToCalendar: false,
        date: eventDate,
        startHour: modalClampedSlot.startHour,
      });
      linkedMeetingId = createdMeeting?.id;
    }

    const chosenRoom = resolvedRoomId ? roomById.get(resolvedRoomId) : undefined;
    const defaultLocation = chosenRoom
      ? linkedMeetingId
        ? `${chosenRoom.name} (${chosenRoom.floor}) + Video Room`
        : `${chosenRoom.name} (${chosenRoom.floor})`
      : linkedMeetingId
        ? 'Achilles Video Room'
        : safeLayer === 'personal'
          ? 'Focus Block'
          : isGuest
            ? 'Virtual Meeting Link'
            : 'Video Meeting';

    const ok = addCalendarEvent({
      title: trimmed,
      layer: safeLayer,
      date: eventDate,
      startHour: modalClampedSlot.startHour,
      durationHours: modalClampedSlot.durationHours,
      roomId: resolvedRoomId,
      location: eventLocation.trim() || defaultLocation,
      meetingId: linkedMeetingId,
      attendeeIds,
      color: LAYER_COLOR_MAP[safeLayer],
    });

    if (ok) {
      setCalendarSelectedDate(eventDate);
      setCreateEventModalOpen(false);
    }
  };

  // Dynamic equipment filter options derived from organization rooms
  const equipmentFilterOptions = useMemo(() => {
    const unique = Array.from(
      new Set(
        meetingRooms
          .flatMap((room) => room.equipment)
          .map((eq) => eq.trim())
          .filter(Boolean)
      )
    ).sort((a, b) => a.localeCompare(b));
    return [
      { value: 'all', label: 'All' },
      ...unique.map((eq) => ({ value: eq, label: eq })),
    ];
  }, [meetingRooms]);

  // Filtered rooms for Rooms View
  const filteredRooms = useMemo(() => {
    const capDef = CAPACITY_FILTER_OPTIONS.find((c) => c.value === capacityFilter);
    const minSeats = capDef?.minSeats ?? 0;

    return meetingRooms.filter((room) => {
      if (room.capacity < minSeats) return false;
      if (equipmentFilter !== 'all') {
        const needle = equipmentFilter.toLowerCase();
        const matches = room.equipment.some((eq) => eq.toLowerCase().includes(needle));
        if (!matches) return false;
      }
      return true;
    });
  }, [meetingRooms, capacityFilter, equipmentFilter]);

  const resolvedLayerForSelect: CalendarLayer =
    isGuest && eventLayer === 'rooms' ? 'team' : eventLayer;

  // Shared Event Popover Content renderer
  const renderEventPopoverBody = (
    ev: CalendarEvent,
    visibility: CalendarEventVisibility,
    forceReserved = false
  ) => {
    const isRestricted = forceReserved || visibility !== 'full';
    const teammateName = getPrimaryTeammateName(ev);
    const room = ev.roomId ? roomById.get(ev.roomId) : undefined;
    const endHour = ev.startHour + ev.durationHours;

    if (isRestricted) {
      return (
        <>
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <span className="inline-flex items-center gap-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                <Lock className="h-3 w-3" />
                {forceReserved ? 'Room Reserved' : 'Team Free/Busy'}
              </span>
              <h3 className="text-sm font-semibold text-foreground mt-0.5 leading-snug">
                {forceReserved ? 'Reserved' : `Busy · ${teammateName}`}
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
            {formatShortDate(ev.date)} · {formatHour(ev.startHour)}–{formatHour(endHour)} ({ev.durationHours}h)
          </p>
          {room && (
            <p className="mt-1.5 inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <Building2 className="h-3.5 w-3.5 shrink-0" />
              <span>
                {room.name} · {room.floor}
              </span>
            </p>
          )}
          <p className="mt-2.5 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground leading-relaxed">
            Only availability is shared for this booking. Event title, attendees, and notes remain private.
          </p>
        </>
      );
    }

    const linkedMeeting = ev.meetingId
      ? meetings.find((m) => m.id === ev.meetingId)
      : undefined;
    const canJoinMeeting = linkedMeeting ? canViewMeeting(currentUser, linkedMeeting) : false;
    const linkedAgenda = ev.agendaDocId
      ? assets.find((a) => a.id === ev.agendaDocId)
      : undefined;
    const canOpenAgenda = linkedAgenda
      ? canViewAsset(currentUser, linkedAgenda, spaces, teams)
      : false;

    return (
      <>
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="text-xs font-semibold uppercase tracking-wider text-primary">
                {ev.layer} Calendar
              </span>
              {ev.isAiScheduled && (
                <span className="inline-flex items-center gap-1 rounded bg-sky-500/10 border border-sky-500/25 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 dark:text-sky-300">
                  <Sparkles className="h-2.5 w-2.5" />
                  Smart Slot
                </span>
              )}
            </div>
            <h3 className="text-sm font-semibold text-foreground mt-0.5 leading-snug">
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
          {formatShortDate(ev.date)} · {formatHour(ev.startHour)}–{formatHour(endHour)} ({ev.durationHours}h)
        </p>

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

        <div className="mt-3 flex items-center gap-1.5 flex-wrap">
          {ev.attendeeIds.map((uid) => {
            const u = getUserById(uid);
            return (
              <Tooltip key={uid} content={u.name}>
                <span className="inline-flex">
                  <UserAvatar user={u} size="xs" />
                </span>
              </Tooltip>
            );
          })}
          <span className="text-[11px] text-muted-foreground ml-0.5 tabular-nums">
            {ev.attendeeIds.length} {ev.attendeeIds.length === 1 ? 'attendee' : 'attendees'}
          </span>
        </div>

        {(canJoinMeeting || canOpenAgenda) && (
          <div className="mt-3.5 pt-3 border-t border-border flex items-center gap-2">
            {canJoinMeeting && linkedMeeting && (
              <Button
                variant="default"
                size="sm"
                className="flex-1"
                onClick={() => {
                  setSelectedEventKey(null);
                  setActiveMeetingId(linkedMeeting.id);
                  setActiveModule('meetings');
                }}
              >
                <Video className="h-3.5 w-3.5" />
                Join Meeting
              </Button>
            )}
            {canOpenAgenda && linkedAgenda && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setSelectedEventKey(null);
                  openWorkspaceAsset(linkedAgenda.id);
                }}
              >
                <FileText className="h-3.5 w-3.5" />
                Agenda
              </Button>
            )}
          </div>
        )}
      </>
    );
  };

  // Render an event block inside Week or Day timeline columns
  const renderTimelineEvents = (dateIso: string, isDayView: boolean) => {
    const dayItems = visibleEvents
      .filter(({ event }) => event.date === dateIso)
      .sort((a, b) => {
        if (a.event.startHour !== b.event.startHour) {
          return a.event.startHour - b.event.startHour;
        }
        return a.visibility === 'full' ? -1 : 1;
      });

    const positioned = dayItems.map((item) => {
      const startA = item.event.startHour;
      const endA = startA + item.event.durationHours;
      const overlaps = dayItems.filter((other) => {
        const startB = other.event.startHour;
        const endB = startB + other.event.durationHours;
        return startA < endB && startB < endA;
      });
      const colCount = Math.max(1, overlaps.length);
      const colIdx = Math.max(
        0,
        overlaps.findIndex((o) => o.event.id === item.event.id)
      );
      return { ...item, colCount, colIdx };
    });

    return positioned.map(({ event: ev, visibility, colCount, colIdx }) => {
      const clampedSlot = clampEventSlot(
        ev.startHour,
        ev.durationHours,
        calSettings.workStartHour,
        calSettings.workEndHour
      );
      const rawTopPx = (clampedSlot.startHour - calSettings.workStartHour) * HOUR_HEIGHT + 2;
      const topPx = Math.min(Math.max(2, rawTopPx), maxGridHeight - 28);
      const availableHeight = Math.max(26, maxGridHeight - topPx - 2);
      const heightPx = Math.min(
        Math.max(clampedSlot.durationHours * HOUR_HEIGHT - 4, Math.min(32, availableHeight)),
        availableHeight
      );
      const isShortCard = isDayView ? heightPx < 52 : heightPx < 48;
      const isMultiHourDay = isDayView && heightPx >= 104;
      const triggerKey = `${isDayView ? 'day' : 'week'}-${ev.id}`;
      const isOpen = selectedEventKey === triggerKey;
      const isBusyOnly = visibility === 'busy';
      const teammateName = isBusyOnly ? getPrimaryTeammateName(ev) : '';
      const room = ev.roomId ? roomById.get(ev.roomId) : undefined;

      const widthPct = 100 / colCount;
      const leftStyle = colCount > 1 ? `calc(${colIdx * widthPct}% + 4px)` : '6px';
      const widthStyle = colCount > 1 ? `calc(${widthPct}% - 8px)` : 'calc(100% - 12px)';

      return (
        <Popover.Root
          key={ev.id}
          open={isOpen}
          onOpenChange={(open) => setSelectedEventKey(open ? triggerKey : null)}
        >
          <Popover.Trigger
            style={{
              top: `${topPx}px`,
              height: `${heightPx}px`,
              left: leftStyle,
              width: widthStyle,
            }}
            onClick={(e) => e.stopPropagation()}
            className={`absolute z-10 rounded-md border pl-3 pr-2.5 text-left transition-[transform,border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.985] overflow-hidden cursor-pointer ${
              isShortCard ? 'py-0.5' : isDayView && !isMultiHourDay ? 'py-1' : 'py-1.5'
            } ${
              isBusyOnly
                ? 'border-border bg-muted/65 text-muted-foreground hover:border-foreground/30'
                : COLOR_STYLES[ev.color]
            }`}
          >
            <span
              className={`absolute left-1 ${
                isShortCard ? 'top-1 bottom-1' : 'top-1.5 bottom-1.5'
              } w-0.5 rounded-full ${
                isBusyOnly ? 'bg-muted-foreground/45' : COLOR_BAR[ev.color]
              }`}
            />

            {isDayView ? (
              isShortCard ? (
                <div className="h-full flex items-center justify-between gap-2 min-w-0">
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <span className="text-[11px] font-mono text-muted-foreground shrink-0 tabular-nums leading-none">
                      {formatHour(clampedSlot.startHour)} –{' '}
                      {formatHour(clampedSlot.startHour + clampedSlot.durationHours)}
                    </span>
                    <span className="text-xs font-semibold truncate inline-flex items-center gap-1 min-w-0 leading-none">
                      {isBusyOnly && <Lock className="h-3 w-3 shrink-0 opacity-75" />}
                      <span className="truncate">
                        {isBusyOnly ? `Busy · ${teammateName}` : ev.title}
                      </span>
                    </span>
                  </div>
                  {!isBusyOnly && (
                    <div className="flex items-center gap-1.5 shrink-0 text-[11px] text-muted-foreground">
                      {room && (
                        <span className="inline-flex items-center gap-1 rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-foreground max-w-[200px] leading-none">
                          <Building2 className="h-2.5 w-2.5 text-amber-600 dark:text-amber-400 shrink-0" />
                          <span className="truncate">{room.name}</span>
                        </span>
                      )}
                      {ev.meetingId && <Video className="h-3 w-3 text-primary shrink-0" />}
                      {ev.isAiScheduled && <Sparkles className="h-3 w-3 text-primary shrink-0" />}
                    </div>
                  )}
                </div>
              ) : isMultiHourDay ? (
                <div className="h-full flex flex-col justify-between gap-2 min-w-0 py-1">
                  <div className="flex items-start justify-between gap-3 min-w-0">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-[11px] font-mono text-muted-foreground tabular-nums leading-none">
                          {formatHour(clampedSlot.startHour)} –{' '}
                          {formatHour(clampedSlot.startHour + clampedSlot.durationHours)}
                        </span>
                        {!isBusyOnly && ev.meetingId && (
                          <span className="inline-flex items-center gap-0.5 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary leading-none">
                            <Video className="h-2.5 w-2.5" />
                            Video
                          </span>
                        )}
                        {!isBusyOnly && ev.agendaDocId && (
                          <span className="inline-flex items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground leading-none">
                            <FileText className="h-2.5 w-2.5" />
                            Agenda
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 mt-1 min-w-0">
                        {isBusyOnly && <Lock className="h-3.5 w-3.5 shrink-0 opacity-75" />}
                        <span className="text-sm font-semibold truncate leading-snug">
                          {isBusyOnly ? `Busy · ${teammateName}` : ev.title}
                        </span>
                      </div>
                    </div>

                    {!isBusyOnly && (
                      <div className="flex items-center gap-2 shrink-0">
                        {room && (
                          <span className="inline-flex items-center gap-1 rounded border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-foreground">
                            <Building2 className="h-3 w-3 text-amber-600 dark:text-amber-400 shrink-0" />
                            <span className="truncate max-w-[280px]">
                              {room.name} · {room.floor}
                            </span>
                          </span>
                        )}
                        {ev.isAiScheduled && (
                          <Sparkles className="h-3.5 w-3.5 text-primary shrink-0" />
                        )}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground min-w-0">
                    <span className="inline-flex items-center gap-1.5 truncate min-w-0">
                      {isBusyOnly ? (
                        <span>Free/Busy only · Availability shared</span>
                      ) : room ? (
                        <>
                          <Building2 className="h-3 w-3 text-muted-foreground shrink-0" />
                          <span className="truncate">
                            {ev.location || `${room.name} · ${room.floor}`}
                          </span>
                        </>
                      ) : (
                        <>
                          <MapPin className="h-3 w-3 text-muted-foreground shrink-0" />
                          <span className="truncate">{ev.location || 'Scheduled'}</span>
                        </>
                      )}
                    </span>

                    {!isBusyOnly && ev.attendeeIds.length > 0 && (
                      <div className="flex items-center gap-2 shrink-0">
                        <div className="flex items-center -space-x-1.5">
                          {ev.attendeeIds.slice(0, 4).map((uid) => (
                            <UserAvatar
                              key={uid}
                              user={getUserById(uid)}
                              size="xs"
                              className="ring-2 ring-card rounded-full"
                            />
                          ))}
                          {ev.attendeeIds.length > 4 && (
                            <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-muted border border-border px-1 text-[10px] font-medium text-muted-foreground ring-2 ring-card tabular-nums">
                              +{ev.attendeeIds.length - 4}
                            </span>
                          )}
                        </div>
                        <span className="text-[11px] text-muted-foreground tabular-nums hidden sm:inline">
                          {ev.attendeeIds.length === 1
                            ? getUserById(ev.attendeeIds[0]).name.split(' ')[0]
                            : `${ev.attendeeIds.length} attendees`}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <div className="h-full flex items-center justify-between gap-4 min-w-0 py-1">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-[11px] font-mono text-muted-foreground tabular-nums leading-none shrink-0">
                        {formatHour(clampedSlot.startHour)} –{' '}
                        {formatHour(clampedSlot.startHour + clampedSlot.durationHours)}
                      </span>
                      {!isBusyOnly && ev.meetingId && (
                        <span className="inline-flex items-center gap-0.5 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary leading-none shrink-0">
                          <Video className="h-2.5 w-2.5" />
                          Video
                        </span>
                      )}
                      {!isBusyOnly && ev.agendaDocId && (
                        <span className="inline-flex items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground leading-none shrink-0">
                          <FileText className="h-2.5 w-2.5" />
                          Agenda
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 mt-0.5 min-w-0">
                      <span className="text-sm font-semibold truncate leading-snug inline-flex items-center gap-1.5 min-w-0">
                        {isBusyOnly && <Lock className="h-3 w-3 shrink-0 opacity-75" />}
                        <span className="truncate">
                          {isBusyOnly ? `Busy · ${teammateName}` : ev.title}
                        </span>
                      </span>
                      {!isBusyOnly && !room && ev.location && (
                        <span className="text-xs text-muted-foreground truncate leading-snug hidden sm:inline">
                          · {ev.location}
                        </span>
                      )}
                      {isBusyOnly && (
                        <span className="text-xs text-muted-foreground truncate leading-snug hidden sm:inline">
                          · Free/Busy only
                        </span>
                      )}
                    </div>
                  </div>

                  {!isBusyOnly && (
                    <div className="flex items-center gap-2.5 shrink-0">
                      {room && (
                        <span className="inline-flex items-center gap-1 rounded border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-foreground">
                          <Building2 className="h-3 w-3 text-amber-600 dark:text-amber-400 shrink-0" />
                          <span className="truncate max-w-[280px]">
                            {room.name} · {room.floor}
                          </span>
                        </span>
                      )}
                      {ev.isAiScheduled && (
                        <Sparkles className="h-3.5 w-3.5 text-primary shrink-0" />
                      )}
                      {ev.attendeeIds.length > 0 && (
                        <div className="flex items-center -space-x-1.5 shrink-0">
                          {ev.attendeeIds.slice(0, 4).map((uid) => (
                            <UserAvatar
                              key={uid}
                              user={getUserById(uid)}
                              size="xs"
                              className="ring-2 ring-card rounded-full"
                            />
                          ))}
                          {ev.attendeeIds.length > 4 && (
                            <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-muted border border-border px-1 text-[10px] font-medium text-muted-foreground ring-2 ring-card tabular-nums">
                              +{ev.attendeeIds.length - 4}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            ) : isShortCard ? (
              <div className="h-full flex items-center justify-between gap-1.5 min-w-0">
                <span className="text-xs font-semibold truncate inline-flex items-center gap-1 min-w-0 leading-none">
                  {isBusyOnly && <Lock className="h-3 w-3 shrink-0 opacity-75" />}
                  <span className="truncate">
                    {isBusyOnly ? `Busy · ${teammateName}` : ev.title}
                  </span>
                </span>
                <span className="text-[11px] font-mono text-muted-foreground shrink-0 tabular-nums leading-none">
                  {formatHour(clampedSlot.startHour)}
                </span>
              </div>
            ) : (
              <div className="h-full flex flex-col justify-between gap-1 min-w-0">
                <div className="min-w-0">
                  <div className="flex items-center justify-between gap-1 min-w-0">
                    <span className="text-xs font-semibold truncate inline-flex items-center gap-1 leading-tight min-w-0">
                      {isBusyOnly && <Lock className="h-3 w-3 shrink-0 opacity-75" />}
                      <span className="truncate">
                        {isBusyOnly ? `Busy · ${teammateName}` : ev.title}
                      </span>
                    </span>
                    {!isBusyOnly && ev.isAiScheduled && (
                      <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary" />
                    )}
                  </div>
                  <div className="flex items-center gap-1 mt-0.5 text-[11px] text-muted-foreground truncate tabular-nums leading-tight">
                    <span className="shrink-0">{formatHour(clampedSlot.startHour)}</span>
                    {!isBusyOnly && room ? (
                      <span className="inline-flex items-center gap-1 truncate text-foreground/80">
                        <span>·</span>
                        <Building2 className="h-2.5 w-2.5 shrink-0 text-amber-600 dark:text-amber-400" />
                        <span className="truncate">{room.name}</span>
                      </span>
                    ) : (
                      <span className="truncate">
                        · {isBusyOnly ? 'Free/Busy only' : ev.location || 'Scheduled'}
                      </span>
                    )}
                  </div>
                </div>

                {!isBusyOnly && heightPx >= 96 && ev.attendeeIds.length > 0 && (
                  <div className="flex items-center -space-x-1.5 min-w-0">
                    {ev.attendeeIds.slice(0, 4).map((uid) => (
                      <UserAvatar
                        key={uid}
                        user={getUserById(uid)}
                        size="xs"
                        className="ring-2 ring-card rounded-full"
                      />
                    ))}
                    {ev.attendeeIds.length > 4 && (
                      <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-muted border border-border px-1 text-[10px] font-medium text-muted-foreground ring-2 ring-card tabular-nums">
                        +{ev.attendeeIds.length - 4}
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}
          </Popover.Trigger>

          <Popover.Portal>
            <Popover.Positioner side="right" sideOffset={8} align="start" className="z-40">
              <Popover.Popup className="w-80 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-4 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
                {renderEventPopoverBody(ev, visibility)}
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      );
    });
  };

  return (
    <div className="h-full flex flex-col bg-background">
      {/* Flush h-14 Header Bar */}
      <header className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex items-center gap-1 shrink-0">
            <Button
              variant="outline"
              size="sm"
              onClick={handlePrev}
              aria-label="Previous period"
              className="px-2"
            >
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setCalendarSelectedDate(todayIso)}
            >
              Today
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={handleNext}
              aria-label="Next period"
              className="px-2"
            >
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>

          <div className="flex items-center gap-2 min-w-0">
            <CalendarIcon className="h-4 w-4 text-primary shrink-0 hidden sm:block" />
            <h1 className="text-base sm:text-lg font-semibold tracking-[-0.02em] text-foreground truncate tabular-nums">
              {headerTitle}
            </h1>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <SegmentedControl<CalendarViewMode>
            value={effectiveViewMode}
            onValueChange={setCalendarViewMode}
            options={viewModeOptions}
            size="md"
            ariaLabel="Calendar view mode"
          />

          <Button
            variant={smartScheduledLabel ? 'outline' : 'copilot'}
            size="md"
            disabled={Boolean(smartScheduledLabel)}
            onClick={handleSmartSchedule}
            className={
              smartScheduledLabel
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 opacity-100'
                : ''
            }
          >
            {smartScheduledLabel ? (
              <Check className="h-4 w-4 shrink-0" />
            ) : (
              <Sparkles className="h-4 w-4 shrink-0" />
            )}
            <span className="hidden lg:inline">
              {smartScheduledLabel
                ? `Smart Slot (${smartScheduledLabel})`
                : 'Copilot Smart Schedule'}
            </span>
            <span className="lg:hidden">
              {smartScheduledLabel ? 'Booked' : 'Smart'}
            </span>
          </Button>

          <Button
            variant="default"
            size="md"
            onClick={() => openCreateEventModal({ date: calendarSelectedDate })}
            className="shrink-0"
          >
            <Plus className="h-4 w-4" />
            <span>New Event</span>
          </Button>
        </div>
      </header>

      {/* VIEW A: MONTH VIEW */}
      {effectiveViewMode === 'month' && (
        <div className="flex-1 flex flex-col min-h-0 overflow-auto bg-background pb-24">
          {/* Weekday Header */}
          <div className="grid grid-cols-7 border-b border-border bg-card/85 sticky top-0 z-10 shrink-0">
            {monthWeekdayLabels.map((label, idx) => {
              const jsWeekday = calSettings.weekStartsOn === 1 ? (idx + 1) % 7 : idx;
              const isWorking = calSettings.workingDays.includes(jsWeekday);
              return (
                <div
                  key={label}
                  className={`px-3 py-2 border-r border-border last:border-r-0 text-xs font-medium uppercase tracking-wider ${
                    isWorking ? 'text-muted-foreground' : 'text-muted-foreground/60 bg-muted/25'
                  }`}
                >
                  {label}
                </div>
              );
            })}
          </div>

          {/* 35 or 42 Day Cells */}
          <div
            className="grid grid-cols-7 flex-1 min-h-0"
            style={{
              gridTemplateRows: `repeat(${monthGridCells.length / 7}, minmax(120px, 1fr))`,
            }}
          >
            {monthGridCells.map((cell) => {
              const isToday = cell.iso === todayIso;
              const isSelected = cell.iso === calendarSelectedDate;
              const isWorkingDay = calSettings.workingDays.includes(cell.weekday);
              const holiday = holidayByDate.get(cell.iso);

              const dayEvents = visibleEvents
                .filter(({ event }) => event.date === cell.iso)
                .sort((a, b) => a.event.startHour - b.event.startHour);

              const maxPills = holiday ? 2 : 3;
              const shownEvents = dayEvents.slice(0, maxPills);
              const overflowCount = dayEvents.length - shownEvents.length;

              return (
                <div
                  key={cell.iso}
                  onClick={() => openCreateEventModal({ date: cell.iso })}
                  className={`group relative border-r border-b border-border [&:nth-child(7n)]:border-r-0 p-1.5 flex flex-col gap-1 transition-colors duration-150 cursor-pointer ${
                    !cell.inCurrentMonth
                      ? 'bg-muted/25'
                      : !isWorkingDay
                        ? 'bg-muted/35'
                        : isSelected
                          ? 'bg-primary/[0.025]'
                          : 'bg-background hover:bg-muted/20'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setCalendarSelectedDate(cell.iso);
                        setCalendarViewMode('day');
                      }}
                      className={`h-6 min-w-6 px-1.5 rounded-full text-xs font-semibold tabular-nums inline-flex items-center justify-center transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.95] cursor-pointer ${
                        isToday
                          ? 'bg-primary text-primary-foreground'
                          : isSelected
                            ? 'bg-accent text-foreground ring-1 ring-primary/35'
                            : cell.inCurrentMonth
                              ? 'text-foreground hover:bg-accent'
                              : 'text-muted-foreground/55 hover:bg-accent'
                      }`}
                    >
                      {cell.dayNumber}
                    </button>

                    <button
                      type="button"
                      aria-label={`New event on ${formatShortDate(cell.iso)}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        openCreateEventModal({ date: cell.iso });
                      }}
                      className="h-5 w-5 rounded flex items-center justify-center text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-accent hover:text-foreground transition-[opacity,transform,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.95] cursor-pointer"
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  {holiday && (
                    <div
                      title={`${holiday.kind === 'public' ? 'Public Holiday' : 'Company Off'}: ${holiday.name}`}
                      className={`rounded border px-1.5 py-0.5 text-[11px] font-medium truncate ${
                        holiday.kind === 'public'
                          ? 'border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                          : 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                      }`}
                    >
                      {holiday.name}
                    </div>
                  )}

                  <div className="space-y-1 min-w-0">
                    {shownEvents.map(({ event: ev, visibility }) => {
                      const isBusyOnly = visibility === 'busy';
                      const teammateName = isBusyOnly ? getPrimaryTeammateName(ev) : '';
                      const room = ev.roomId ? roomById.get(ev.roomId) : undefined;
                      const triggerKey = `month-${ev.id}`;
                      const isOpen = selectedEventKey === triggerKey;

                      return (
                        <Popover.Root
                          key={ev.id}
                          open={isOpen}
                          onOpenChange={(open) => setSelectedEventKey(open ? triggerKey : null)}
                        >
                          <Popover.Trigger
                            onClick={(e) => e.stopPropagation()}
                            className={`w-full rounded border px-1.5 py-0.5 text-left text-[11px] flex items-center gap-1 min-w-0 transition-[transform,border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                              isBusyOnly
                                ? 'border-border bg-muted/65 text-muted-foreground hover:border-foreground/30'
                                : MONTH_PILL_STYLES[ev.color]
                            }`}
                          >
                            <span
                              className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                                isBusyOnly ? 'bg-muted-foreground/60' : COLOR_BAR[ev.color]
                              }`}
                            />
                            <span className="font-mono text-[10px] text-muted-foreground shrink-0 tabular-nums">
                              {formatHour(ev.startHour)}
                            </span>
                            {isBusyOnly && <Lock className="h-2.5 w-2.5 shrink-0 opacity-75" />}
                            <span className="truncate font-medium flex-1 min-w-0">
                              {isBusyOnly ? `Busy · ${teammateName}` : ev.title}
                            </span>
                            {!isBusyOnly && room && (
                              <Building2 className="h-2.5 w-2.5 shrink-0 text-amber-600 dark:text-amber-400" />
                            )}
                          </Popover.Trigger>

                          <Popover.Portal>
                            <Popover.Positioner
                              side="right"
                              sideOffset={8}
                              align="start"
                              className="z-40"
                            >
                              <Popover.Popup className="w-80 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-4 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
                                {renderEventPopoverBody(ev, visibility)}
                              </Popover.Popup>
                            </Popover.Positioner>
                          </Popover.Portal>
                        </Popover.Root>
                      );
                    })}

                    {overflowCount > 0 && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setCalendarSelectedDate(cell.iso);
                          setCalendarViewMode('day');
                        }}
                        className="w-full rounded px-1.5 py-0.5 text-left text-[11px] font-medium text-primary hover:bg-primary/10 transition-colors duration-150 cursor-pointer tabular-nums"
                      >
                        +{overflowCount} more
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* VIEW B: WEEK VIEW */}
      {effectiveViewMode === 'week' && (
        <div className="flex-1 overflow-auto relative bg-background pb-24">
          <div className="min-w-[780px]">
            {/* Sticky Day Header */}
            <div
              className="sticky top-0 z-20 grid border-b border-border bg-card/95 backdrop-blur-xs"
              style={{
                gridTemplateColumns: `${timeColWidth} repeat(${visibleWeekDates.length}, minmax(0, 1fr))`,
              }}
            >
              {renderTimezoneHeaderCell()}

              {visibleWeekDates.map((iso, idx) => {
                const { weekdayShort, dayNumber, monthShort } = formatDayHeader(iso);
                const isToday = iso === todayIso;
                const isWorking = calSettings.workingDays.includes(getWeekday(iso));
                const holiday = holidayByDate.get(iso);
                const showMonthPrefix = idx === 0 || dayNumber === 1;

                return (
                  <div
                    key={iso}
                    onClick={() => {
                      setCalendarSelectedDate(iso);
                      setCalendarViewMode('day');
                    }}
                    className={`px-3 py-2 border-r border-border last:border-r-0 cursor-pointer transition-colors duration-150 ${
                      isToday
                        ? 'bg-primary/[0.03]'
                        : !isWorking && calendarShowNonWorkingDays
                          ? 'bg-muted/30'
                          : 'hover:bg-muted/25'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span
                        className={`text-[11px] font-medium ${
                          isToday ? 'text-primary' : 'text-muted-foreground'
                        }`}
                      >
                        {weekdayShort}
                      </span>
                      {!isWorking && (
                        <span className="text-[10px] font-medium text-muted-foreground/75">
                          Off
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 mt-1">
                      {isToday ? (
                        <>
                          {showMonthPrefix && (
                            <span className="text-sm font-medium text-primary tabular-nums">
                              {monthShort}
                            </span>
                          )}
                          <span className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-primary text-primary-foreground text-sm font-semibold tabular-nums shadow-2xs">
                            {dayNumber}
                          </span>
                        </>
                      ) : (
                        <span className="inline-flex h-7 items-center text-base font-medium text-foreground tabular-nums tracking-[-0.01em]">
                          {showMonthPrefix ? `${monthShort} ${dayNumber}` : dayNumber}
                        </span>
                      )}
                    </div>
                    {holiday && (
                      <div
                        title={holiday.name}
                        className={`mt-1 truncate rounded border px-1.5 py-0.5 text-[10px] font-medium ${
                          holiday.kind === 'public'
                            ? 'border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                            : 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                        }`}
                      >
                        {holiday.name}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Grid Body */}
            <div
              className="grid relative"
              style={{
                gridTemplateColumns: `${timeColWidth} repeat(${visibleWeekDates.length}, minmax(0, 1fr))`,
              }}
            >
              {/* Primary (+ Optional Secondary) Time Axis */}
              <div className="border-r border-border bg-background">
                {hours.map((h) => (
                  <div
                    key={h}
                    style={{ height: `${HOUR_HEIGHT}px` }}
                    className={`px-2 pt-1.5 flex items-start text-[11px] font-medium text-muted-foreground tabular-nums select-none ${
                      hasSecondaryTz ? 'justify-between gap-1' : 'justify-end'
                    }`}
                  >
                    {hasSecondaryTz && (
                      <span className="opacity-65">{formatSecondaryHour(h)}</span>
                    )}
                    <span>{formatHour(h)}</span>
                  </div>
                ))}
              </div>

              {/* Day Columns */}
              {visibleWeekDates.map((iso) => {
                const isToday = iso === todayIso;
                const isWorking = calSettings.workingDays.includes(getWeekday(iso));

                return (
                  <div
                    key={iso}
                    className={`relative border-r border-border last:border-r-0 ${
                      isToday
                        ? 'bg-primary/[0.012]'
                        : !isWorking && calendarShowNonWorkingDays
                          ? 'bg-muted/30'
                          : ''
                    }`}
                  >
                    {hours.map((h) => (
                      <button
                        key={h}
                        type="button"
                        style={{ height: `${HOUR_HEIGHT}px` }}
                        aria-label={`Schedule on ${formatShortDate(iso)} at ${formatHour(h)}`}
                        onClick={() => openCreateEventModal({ date: iso, startHour: h })}
                        className="group w-full border-b border-border/70 flex items-start justify-end p-1.5 text-left hover:bg-primary/[0.04] transition-colors duration-150 cursor-pointer"
                      >
                        <span className="opacity-0 group-hover:opacity-100 inline-flex items-center gap-0.5 rounded bg-background/90 border border-border px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground shadow-2xs transition-opacity duration-150 tabular-nums">
                          <Plus className="h-2.5 w-2.5" />
                          {formatHour(h)}
                        </span>
                      </button>
                    ))}

                    {isToday && nowIndicatorTopPx !== null && (
                      <div
                        style={{ top: `${nowIndicatorTopPx}px` }}
                        className="pointer-events-none absolute left-0 right-0 z-20 flex items-center"
                      >
                        <span className="-ml-1 h-2 w-2 rounded-full bg-primary shrink-0" />
                        <div className="h-0.5 flex-1 bg-primary" />
                      </div>
                    )}

                    {renderTimelineEvents(iso, false)}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* VIEW C: DAY VIEW */}
      {effectiveViewMode === 'day' && (() => {
        const dayHoliday = holidayByDate.get(calendarSelectedDate);
        const dayIsWorking = calSettings.workingDays.includes(getWeekday(calendarSelectedDate));
        const isToday = calendarSelectedDate === todayIso;
        const { weekdayShort, dayNumber, monthShort } = formatDayHeader(calendarSelectedDate);

        return (
          <div className="flex-1 overflow-auto relative bg-background pb-24">
            {/* Sticky Day Header */}
            <div
              className="sticky top-0 z-20 grid border-b border-border bg-card/95 backdrop-blur-xs"
              style={{ gridTemplateColumns: `${timeColWidth} 1fr` }}
            >
              {renderTimezoneHeaderCell()}

              <div className="px-4 py-2 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span
                    className={`text-[11px] font-medium uppercase tracking-wider ${
                      isToday ? 'text-primary' : 'text-muted-foreground'
                    }`}
                  >
                    {weekdayShort}
                  </span>
                  {isToday ? (
                    <span className="inline-flex items-center gap-1.5">
                      <span className="text-sm font-medium text-primary">{monthShort}</span>
                      <span className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-primary text-primary-foreground text-sm font-semibold tabular-nums shadow-2xs">
                        {dayNumber}
                      </span>
                    </span>
                  ) : (
                    <span className="text-base font-medium text-foreground tabular-nums tracking-[-0.01em]">
                      {monthShort} {dayNumber}
                    </span>
                  )}
                  {hasSecondaryTz && activeSecondaryTz && (
                    <span className="hidden sm:inline-flex items-center gap-1 text-xs text-muted-foreground tabular-nums ml-1">
                      <Clock className="h-3.5 w-3.5 text-primary" />
                      {primaryTzShort} + {activeSecondaryTz}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  {dayHoliday && (
                    <span
                      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium ${
                        dayHoliday.kind === 'public'
                          ? 'border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                          : 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                      }`}
                    >
                      {dayHoliday.kind === 'public' ? 'Public Holiday' : 'Company Off'}:{' '}
                      {dayHoliday.name}
                    </span>
                  )}
                  {!dayHoliday && !dayIsWorking && (
                    <span className="inline-flex items-center rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-medium text-muted-foreground">
                      Non-working day
                    </span>
                  )}
                </div>
              </div>
            </div>

            {/* Single-Day Timeline Body */}
            <div
              className="grid relative"
              style={{ gridTemplateColumns: `${timeColWidth} 1fr` }}
            >
              <div className="border-r border-border bg-background">
                {hours.map((h) => (
                  <div
                    key={h}
                    style={{ height: `${HOUR_HEIGHT}px` }}
                    className={`px-2 pt-1.5 flex items-start text-[11px] font-medium text-muted-foreground tabular-nums select-none ${
                      hasSecondaryTz ? 'justify-between gap-1' : 'justify-end'
                    }`}
                  >
                    {hasSecondaryTz && (
                      <span className="opacity-65">{formatSecondaryHour(h)}</span>
                    )}
                    <span>{formatHour(h)}</span>
                  </div>
                ))}
              </div>

              <div
                className={`relative ${
                  isToday ? 'bg-primary/[0.015]' : !dayIsWorking ? 'bg-muted/25' : ''
                }`}
              >
                {hours.map((h) => (
                  <button
                    key={h}
                    type="button"
                    style={{ height: `${HOUR_HEIGHT}px` }}
                    aria-label={`Schedule on ${formatShortDate(calendarSelectedDate)} at ${formatHour(h)}`}
                    onClick={() =>
                      openCreateEventModal({ date: calendarSelectedDate, startHour: h })
                    }
                    className="group w-full border-b border-border/70 flex items-center justify-end px-4 hover:bg-primary/[0.04] transition-colors duration-150 cursor-pointer"
                  >
                    <span className="opacity-0 group-hover:opacity-100 inline-flex items-center gap-1 rounded-md border border-border bg-background/95 px-2 py-1 text-xs font-medium text-muted-foreground shadow-2xs transition-opacity duration-150 tabular-nums">
                      <Plus className="h-3.5 w-3.5 text-primary" />
                      Schedule at {formatHour(h)}
                    </span>
                  </button>
                ))}

                {isToday && nowIndicatorTopPx !== null && (
                  <div
                    style={{ top: `${nowIndicatorTopPx}px` }}
                    className="pointer-events-none absolute left-0 right-0 z-20 flex items-center"
                  >
                    <span className="-ml-1 h-2 w-2 rounded-full bg-primary shrink-0" />
                    <div className="h-0.5 flex-1 bg-primary" />
                  </div>
                )}

                {renderTimelineEvents(calendarSelectedDate, true)}
              </div>
            </div>
          </div>
        );
      })()}

      {/* VIEW D: ROOMS VIEW (Non-Guest Only) */}
      {effectiveViewMode === 'rooms' && !isGuest && (() => {
        const roomsHoliday = holidayByDate.get(calendarSelectedDate);

        return (
          <div className="flex-1 flex flex-col min-h-0 bg-background">
            {/* Top Filter Strip */}
            <div className="px-6 py-2.5 border-b border-border bg-card/60 flex flex-wrap items-center justify-between gap-3 shrink-0">
              <div className="flex flex-wrap items-center gap-3">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs font-medium text-muted-foreground mr-1">
                    Capacity:
                  </span>
                  {CAPACITY_FILTER_OPTIONS.map((opt) => {
                    const active = capacityFilter === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setCapacityFilter(opt.value)}
                        className={`h-7 px-2.5 rounded-md border text-xs font-medium transition-[transform,background-color,border-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer tabular-nums ${
                          active
                            ? 'border-primary bg-primary/10 text-foreground'
                            : 'border-border bg-background text-muted-foreground hover:text-foreground hover:bg-muted/50'
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>

                <div className="h-4 w-px bg-border hidden sm:block" />

                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-xs font-medium text-muted-foreground mr-1">
                    Equipment:
                  </span>
                  {equipmentFilterOptions.map((opt) => {
                    const active = equipmentFilter === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setEquipmentFilter(opt.value)}
                        className={`h-7 px-2.5 rounded-md border text-xs font-medium transition-[transform,background-color,border-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer ${
                          active
                            ? 'border-primary bg-primary/10 text-foreground'
                            : 'border-border bg-background text-muted-foreground hover:text-foreground hover:bg-muted/50'
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
                {roomsHoliday && (
                  <span
                    className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-medium ${
                      roomsHoliday.kind === 'public'
                        ? 'border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                        : 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                    }`}
                  >
                    <AlertTriangle className="h-3 w-3" />
                    Holiday: {roomsHoliday.name}
                  </span>
                )}
                <span>
                  <NumberFlow value={filteredRooms.length} /> of {meetingRooms.length} rooms shown
                  {' · '}click any free slot to book
                </span>
              </div>
            </div>

            {/* Resource Timeline Grid */}
            {filteredRooms.length === 0 ? (
              <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
                <Building2 className="h-8 w-8 text-muted-foreground/60 mb-2" />
                <p className="text-sm font-medium text-foreground">
                  No meeting rooms match your filters
                </p>
                <p className="text-xs text-muted-foreground mt-1">
                  Try lowering the capacity threshold or clearing equipment filters.
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-3"
                  onClick={() => {
                    setCapacityFilter('any');
                    setEquipmentFilter('all');
                  }}
                >
                  Reset filters
                </Button>
              </div>
            ) : (
              <div className="flex-1 overflow-auto bg-background pb-24">
                <div
                  className="min-w-[920px]"
                  style={{
                    minWidth: `${220 + hours.length * 92}px`,
                  }}
                >
                  {/* Sticky Hourly Header */}
                  <div
                    className="sticky top-0 z-20 grid border-b border-border bg-card/95 backdrop-blur-xs"
                    style={{
                      gridTemplateColumns: `220px repeat(${hours.length}, minmax(92px, 1fr))`,
                    }}
                  >
                    <div className="sticky left-0 z-30 bg-card px-4 py-2.5 border-r border-border flex items-center justify-between">
                      <span className="text-xs font-semibold text-foreground">Room</span>
                      <span className="text-[11px] text-muted-foreground tabular-nums">
                        {formatShortDate(calendarSelectedDate)}
                      </span>
                    </div>
                    {hours.map((h) => (
                      <div
                        key={h}
                        className="px-2.5 py-2.5 border-r border-border last:border-r-0 text-xs font-mono font-medium text-muted-foreground tabular-nums"
                      >
                        {formatHour(h)}
                      </div>
                    ))}
                  </div>

                  {/* Room Rows */}
                  <div>
                    {filteredRooms.map((room, roomIdx) => {
                      const roomEvents = calendarEvents
                        .filter(
                          (ev) => ev.roomId === room.id && ev.date === calendarSelectedDate
                        )
                        .sort((a, b) => a.startHour - b.startHour);
                      const isTodayDuringWorkHours =
                        calendarSelectedDate === todayIso && roomsNowLeftPct !== null;
                      const isRoomInUseNow =
                        isTodayDuringWorkHours &&
                        roomEvents.some(
                          (ev) =>
                            currentHourFloat >= ev.startHour &&
                            currentHourFloat < ev.startHour + ev.durationHours
                        );

                      return (
                        <div
                          key={room.id}
                          className="grid border-b border-border min-h-[84px]"
                          style={{
                            gridTemplateColumns: `220px minmax(0, 1fr)`,
                          }}
                        >
                          {/* Sticky Room Info Cell */}
                          <div className="sticky left-0 z-10 bg-card px-4 py-3 border-r border-border flex flex-col justify-between gap-1.5">
                            <div>
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-sm font-semibold text-foreground truncate">
                                  {room.name}
                                </span>
                                <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/40 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums shrink-0">
                                  <Users className="h-3 w-3" />
                                  {room.capacity}
                                </span>
                              </div>
                              <div className="flex items-center justify-between gap-2 mt-0.5">
                                <p className="text-xs text-muted-foreground truncate">
                                  {room.floor}
                                </p>
                                {isTodayDuringWorkHours && (
                                  <span
                                    className={`inline-flex items-center gap-1 text-[11px] font-medium shrink-0 ${
                                      isRoomInUseNow
                                        ? 'text-amber-700 dark:text-amber-400'
                                        : 'text-emerald-700 dark:text-emerald-400'
                                    }`}
                                  >
                                    <span
                                      className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                                        isRoomInUseNow ? 'bg-amber-500' : 'bg-emerald-500'
                                      }`}
                                    />
                                    {isRoomInUseNow ? 'In use' : 'Available now'}
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="flex flex-wrap gap-1">
                              {room.equipment.slice(0, 3).map((eq) => (
                                <span
                                  key={eq}
                                  className="rounded bg-muted/60 px-1.5 py-0.5 text-[10px] text-muted-foreground"
                                >
                                  {eq}
                                </span>
                              ))}
                              {room.equipment.length > 3 && (
                                <span className="rounded bg-muted/60 px-1.5 py-0.5 text-[10px] text-muted-foreground tabular-nums">
                                  +{room.equipment.length - 3}
                                </span>
                              )}
                            </div>
                          </div>

                          {/* Hourly Timeline Track */}
                          <div className="relative">
                            <div
                              className="grid h-full"
                              style={{
                                gridTemplateColumns: `repeat(${hours.length}, minmax(92px, 1fr))`,
                              }}
                            >
                              {hours.map((h) => (
                                <button
                                  key={h}
                                  type="button"
                                  aria-label={`Book ${room.name} at ${formatHour(h)}`}
                                  onClick={() =>
                                    openCreateEventModal({
                                      date: calendarSelectedDate,
                                      startHour: h,
                                      roomId: room.id,
                                    })
                                  }
                                  className="group border-r border-border/70 last:border-r-0 h-full min-h-[84px] flex items-center justify-center hover:bg-primary/10 transition-colors duration-150 cursor-pointer"
                                >
                                  <span className="opacity-0 group-hover:opacity-100 h-6 w-6 rounded-md border border-primary/30 bg-background text-primary flex items-center justify-center shadow-2xs transition-opacity duration-150">
                                    <Plus className="h-3.5 w-3.5" />
                                  </span>
                                </button>
                              ))}
                            </div>

                            {isTodayDuringWorkHours && roomsNowLeftPct !== null && (
                              <div
                                style={{ left: `${roomsNowLeftPct}%` }}
                                className="pointer-events-none absolute top-0 bottom-0 z-20 flex flex-col items-center -translate-x-1/2"
                              >
                                {roomIdx === 0 && (
                                  <span className="h-2 w-2 rounded-full bg-primary shrink-0" />
                                )}
                                <div className="w-0.5 flex-1 bg-primary/85" />
                              </div>
                            )}

                            {/* Booked Room Events */}
                            {roomEvents.map((ev) => {
                              const clamped = clampEventSlot(
                                ev.startHour,
                                ev.durationHours,
                                calSettings.workStartHour,
                                calSettings.workEndHour
                              );
                              const totalHours = Math.max(1, hours.length);
                              const leftPct =
                                ((clamped.startHour - calSettings.workStartHour) / totalHours) *
                                100;
                              const widthPct = (clamped.durationHours / totalHours) * 100;

                              const visibility = getCalendarEventVisibility(
                                currentUser,
                                ev,
                                teams
                              );
                              const isReserved = visibility !== 'full';
                              const organizer = ev.attendeeIds[0]
                                ? getUserById(ev.attendeeIds[0])
                                : undefined;
                              const triggerKey = `room-${room.id}-${ev.id}`;
                              const isOpen = selectedEventKey === triggerKey;

                              return (
                                <Popover.Root
                                  key={ev.id}
                                  open={isOpen}
                                  onOpenChange={(open) =>
                                    setSelectedEventKey(open ? triggerKey : null)
                                  }
                                >
                                  <Popover.Trigger
                                    style={{
                                      left: `calc(${leftPct}% + 4px)`,
                                      width: `calc(${widthPct}% - 8px)`,
                                    }}
                                    className={`absolute top-2 bottom-2 z-10 rounded-md border pl-3 pr-2.5 py-1.5 text-left flex flex-col justify-between overflow-hidden transition-[transform,border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.985] cursor-pointer ${
                                      isReserved
                                        ? 'border-border bg-muted/75 text-muted-foreground hover:border-foreground/30'
                                        : COLOR_STYLES[ev.color]
                                    }`}
                                  >
                                    <span
                                      className={`absolute left-1 top-1.5 bottom-1.5 w-0.5 rounded-full ${
                                        isReserved ? 'bg-muted-foreground/45' : COLOR_BAR[ev.color]
                                      }`}
                                    />
                                    <div className="flex items-center gap-1 min-w-0">
                                      {isReserved && <Lock className="h-3 w-3 shrink-0 opacity-75" />}
                                      <span className="text-xs font-semibold truncate">
                                        {isReserved ? 'Reserved' : ev.title}
                                      </span>
                                    </div>
                                    <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground tabular-nums">
                                      <span className="truncate">
                                        {formatHour(clamped.startHour)}–
                                        {formatHour(clamped.startHour + clamped.durationHours)}
                                      </span>
                                      {!isReserved && organizer && (
                                        <span className="truncate">{organizer.name}</span>
                                      )}
                                    </div>
                                  </Popover.Trigger>

                                  <Popover.Portal>
                                    <Popover.Positioner
                                      side="bottom"
                                      sideOffset={8}
                                      align="start"
                                      className="z-40"
                                    >
                                      <Popover.Popup className="w-80 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-4 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
                                        {renderEventPopoverBody(ev, visibility, isReserved)}
                                      </Popover.Popup>
                                    </Popover.Positioner>
                                  </Popover.Portal>
                                </Popover.Root>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
          </div>
        );
      })()}

      {/* + New Event Dialog */}
      <Dialog open={createEventModalOpen} onOpenChange={setCreateEventModalOpen}>
        <DialogContent
          title="New Event"
          description="Schedule an event or reserve a meeting room."
          className="max-w-lg p-0 overflow-hidden max-h-[88vh] flex flex-col"
        >
          <form
            onSubmit={handleCreateEvent}
            className="flex flex-col flex-1 min-h-0 overflow-hidden"
          >
            <div className="p-5 space-y-4 overflow-y-auto flex-1 min-h-0">
              <div className="space-y-1.5">
                <label
                  htmlFor="new-event-title"
                  className="text-xs font-medium text-foreground block"
                >
                  Title
                </label>
                <input
                  id="new-event-title"
                  type="text"
                  autoFocus
                  required
                  value={eventTitle}
                  onChange={(e) => setEventTitle(e.target.value)}
                  placeholder="Add event title"
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
                />
              </div>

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
                    value={eventStartHour}
                    onValueChange={handleStartHourChange}
                    options={startTimeOptions}
                    aria-label="Start time"
                    className="w-full"
                  />
                </div>
                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-foreground block">Duration</span>
                  <Select
                    value={eventDuration}
                    onValueChange={setEventDuration}
                    options={availableDurationOptions}
                    aria-label="Event duration"
                    className="w-full"
                  />
                </div>
              </div>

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
                    value={resolvedLayerForSelect}
                    onValueChange={(val) => setEventLayer(val)}
                    options={layerOptions}
                    aria-label="Calendar layer"
                    className="w-full"
                  />
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="new-event-location"
                    className="text-xs font-medium text-foreground block"
                  >
                    Location {eventRoomId && !isGuest ? '(Optional override)' : ''}
                  </label>
                  <input
                    id="new-event-location"
                    type="text"
                    value={eventLocation}
                    onChange={(e) => setEventLocation(e.target.value)}
                    placeholder={
                      selectedRoomStatus
                        ? `${selectedRoomStatus.room.name} (${selectedRoomStatus.room.floor})`
                        : addVideoRoom && !isGuest
                          ? 'Achilles Video Room'
                          : isGuest
                            ? 'Virtual Meeting Link'
                            : 'Virtual Link or Address'
                    }
                    className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
                  />
                </div>
              </div>

              {/* Meeting Room Booking Picker (Internal Users Only) */}
              {!isGuest && meetingRooms.length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground flex items-center gap-1.5">
                      <Building2 className="h-3.5 w-3.5 text-muted-foreground" />
                      Meeting Room Booking
                    </span>
                    <span className="text-[11px] text-muted-foreground tabular-nums">
                      {formatShortDate(eventDate)} · {formatHour(modalClampedSlot.startHour)}–
                      {formatHour(modalClampedSlot.startHour + modalClampedSlot.durationHours)}
                    </span>
                  </div>

                  <div className="grid grid-cols-1 gap-1.5">
                    <button
                      type="button"
                      onClick={() => setEventRoomId('')}
                      className={`flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-left text-xs transition-[transform,border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.99] cursor-pointer ${
                        eventRoomId === ''
                          ? 'border-primary bg-primary/[0.06] text-foreground font-medium'
                          : 'border-border bg-background text-muted-foreground hover:text-foreground hover:bg-muted/40'
                      }`}
                    >
                      <span>None (No physical room)</span>
                      {eventRoomId === '' && <Check className="h-3.5 w-3.5 text-primary shrink-0" />}
                    </button>

                    {roomStatuses.map(({ room, conflicts }) => {
                      const hasConflict = conflicts.length > 0;
                      const isSelected = eventRoomId === room.id;
                      const firstConflict = conflicts[0];

                      return (
                        <button
                          key={room.id}
                          type="button"
                          disabled={hasConflict}
                          onClick={() => setEventRoomId(room.id)}
                          className={`flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-left transition-[transform,border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] ${
                            hasConflict
                              ? 'border-border bg-muted/40 text-muted-foreground opacity-75 cursor-not-allowed'
                              : isSelected
                                ? 'border-primary bg-primary/[0.06] text-foreground cursor-pointer active:scale-[0.99]'
                                : 'border-border bg-background text-foreground hover:border-primary/40 hover:bg-muted/30 cursor-pointer active:scale-[0.99]'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="text-xs font-semibold truncate">{room.name}</span>
                              <span className="text-[11px] text-muted-foreground tabular-nums">
                                · {room.floor} · {room.capacity} seats
                              </span>
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            {hasConflict && firstConflict ? (
                              <span className="rounded border border-rose-500/25 bg-rose-500/10 px-1.5 py-0.5 text-[11px] font-medium text-rose-700 dark:text-rose-300 tabular-nums">
                                Booked ({formatHour(firstConflict.startHour)}–
                                {formatHour(
                                  firstConflict.startHour + firstConflict.durationHours
                                )}
                                )
                              </span>
                            ) : (
                              <span className="rounded border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                                Available
                              </span>
                            )}
                            {isSelected && !hasConflict && (
                              <Check className="h-3.5 w-3.5 text-primary shrink-0" />
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  {selectedRoomStatus && selectedRoomStatus.conflicts.length > 0 && (
                    <p className="text-xs text-rose-600 dark:text-rose-400">
                      {selectedRoomStatus.room.name} conflicts with an existing booking at this
                      time. Select an available room or adjust the time slot.
                    </p>
                  )}
                </div>
              )}

              {!isGuest && (
                <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/35 px-3.5 py-2.5">
                  <label
                    htmlFor="new-event-video-room"
                    className="flex items-center gap-2.5 min-w-0 cursor-pointer"
                  >
                    <div className="h-7 w-7 rounded-md border border-primary/25 bg-primary/10 text-primary flex items-center justify-center shrink-0">
                      <Video className="h-3.5 w-3.5" />
                    </div>
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-foreground">
                        Add Achilles Video Room
                      </p>
                      <p className="text-[11px] text-muted-foreground truncate">
                        Creates a synced upcoming room with AI notes
                      </p>
                    </div>
                  </label>
                  <Switch
                    id="new-event-video-room"
                    checked={addVideoRoom}
                    onCheckedChange={setAddVideoRoom}
                    aria-label="Add Achilles Video Room"
                  />
                </div>
              )}

              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground tabular-nums">
                    Attendees ({1 + eventAttendeeIds.length})
                  </span>
                  {isGuest && (
                    <span className="text-[11px] text-muted-foreground">
                      Scoped to shared collaborators
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap gap-1.5">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/35 bg-primary/10 px-2.5 py-1 text-xs font-medium text-foreground">
                    <UserAvatar user={currentUser} size="xs" />
                    <span>{currentUser.name.split(' ')[0]} (You)</span>
                  </span>

                  {permittedAttendees.map((u) => {
                    const selected = eventAttendeeIds.includes(u.id);
                    return (
                      <button
                        key={u.id}
                        type="button"
                        onClick={() => toggleAttendee(u.id)}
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
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setCreateEventModalOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                variant="default"
                size="sm"
                disabled={
                  !eventTitle.trim() ||
                  Boolean(selectedRoomStatus && selectedRoomStatus.conflicts.length > 0)
                }
              >
                Schedule Event
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
};
