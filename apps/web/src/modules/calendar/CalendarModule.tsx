import React, { useEffect, useMemo, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import {
  Calendar as CalendarIcon,
  Check,
  Clock,
  FileText,
  Lock,
  Plus,
  Sparkles,
  Video,
  X,
} from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import type { CalendarEvent, CalendarLayer } from '../../types/achilles';
import {
  canViewAsset,
  canViewMeeting,
  getCalendarEventVisibility,
  getCollaboratorIdsForGuest,
  isTeamMember,
} from '../../lib/permissions';
import {
  DURATION_OPTIONS,
  START_TIME_OPTIONS,
  TODAY_DAY_INDEX,
  WORK_DAY_END_HOUR,
  WORK_DAY_START_HOUR,
  WORK_DAYS,
  WORK_HOURS,
  WORK_WEEK_FULL_RANGE_LABEL,
  clampEventSlot,
  formatHour,
} from '../../lib/schedule';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { Select, type SelectOption } from '../../components/ui/select';
import { Switch } from '../../components/ui/switch';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';

const HOUR_HEIGHT = 64;
const MAX_GRID_HEIGHT = WORK_HOURS.length * HOUR_HEIGHT;

const DAY_OPTIONS: SelectOption<string>[] = WORK_DAYS.map((d) => ({
  value: String(d.index),
  label: `${d.label}, ${d.date}`,
}));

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

const LAYER_COLOR_MAP: Record<CalendarLayer, CalendarEvent['color']> = {
  personal: 'emerald',
  team: 'blue',
  rooms: 'amber',
};

export const CalendarModule: React.FC = () => {
  const {
    currentUser,
    users,
    teams,
    channels,
    projects,
    spaces,
    assets,
    meetings,
    calendarLayers,
    calendarEvents,
    createEventModalOpen,
    setCreateEventModalOpen,
    addCalendarEvent,
    createMeeting,
    secondaryTimezone,
    getUserById,
    navigateToEntity,
    openWorkspaceAsset,
  } = useAchilles();

  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [smartScheduledByUser, setSmartScheduledByUser] = useState<Record<string, boolean>>({});
  const smartScheduled = Boolean(smartScheduledByUser[currentUser.id]);

  // + New Event modal state
  const [eventTitle, setEventTitle] = useState('');
  const [eventDayIndex, setEventDayIndex] = useState<string>(String(TODAY_DAY_INDEX));
  const [eventStartHour, setEventStartHour] = useState<string>('10');
  const [eventDuration, setEventDuration] = useState<string>('1');
  const [eventLayer, setEventLayer] = useState<CalendarLayer>('team');
  const [eventLocation, setEventLocation] = useState('');
  const [eventAttendeeIds, setEventAttendeeIds] = useState<string[]>([]);
  const [addVideoRoom, setAddVideoRoom] = useState(false);

  const isGuest = currentUser.orgRole === 'guest';

  useEffect(() => {
    if (createEventModalOpen) {
      setEventTitle('');
      setEventDayIndex(String(TODAY_DAY_INDEX));
      setEventStartHour('10');
      setEventDuration('1');
      setEventLayer('team');
      setEventLocation('');
      setEventAttendeeIds([]);
      setAddVideoRoom(false);
    }
  }, [createEventModalOpen]);

  const availableDurationOptions = useMemo<SelectOption<string>[]>(() => {
    const startNum = Number(eventStartHour);
    const maxDuration = Math.max(
      0.5,
      WORK_DAY_END_HOUR - (Number.isFinite(startNum) ? startNum : WORK_DAY_START_HOUR)
    );
    const filtered = DURATION_OPTIONS.filter((opt) => Number(opt.value) <= maxDuration);
    return filtered.length > 0 ? filtered : [DURATION_OPTIONS[0]];
  }, [eventStartHour]);

  const handleStartHourChange = (nextStart: string) => {
    setEventStartHour(nextStart);
    const startNum = Number(nextStart);
    const maxDuration = Math.max(
      0.5,
      WORK_DAY_END_HOUR - (Number.isFinite(startNum) ? startNum : WORK_DAY_START_HOUR)
    );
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

  const handleOpenNewEvent = () => {
    setCreateEventModalOpen(true);
  };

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
    const clampedSlot = clampEventSlot(Number(eventStartHour), Number(eventDuration));
    const safeDayIndex = Math.max(
      0,
      Math.min(WORK_DAYS.length - 1, Math.round(Number(eventDayIndex)))
    );
    const attendeeIds = Array.from(new Set([currentUser.id, ...eventAttendeeIds]));

    let linkedMeetingId: string | undefined;
    if (addVideoRoom && !isGuest) {
      const dayShort = WORK_DAYS[safeDayIndex]?.shortLabel ?? 'Upcoming';
      const createdMeeting = createMeeting({
        title: trimmed,
        status: 'upcoming',
        timeLabel: `${dayShort} · ${formatHour(clampedSlot.startHour)}`,
        participantIds: attendeeIds,
        addToCalendar: false,
        dayIndex: safeDayIndex,
        startHour: clampedSlot.startHour,
      });
      linkedMeetingId = createdMeeting?.id;
    }

    const defaultLocation =
      linkedMeetingId
        ? 'Achilles Video Room'
        : safeLayer === 'rooms'
          ? 'Meeting Room A'
          : safeLayer === 'personal'
            ? 'Focus Block'
            : isGuest
              ? 'Virtual Meeting Link'
              : 'Video Meeting';

    addCalendarEvent({
      title: trimmed,
      layer: safeLayer,
      dayIndex: safeDayIndex,
      startHour: clampedSlot.startHour,
      durationHours: clampedSlot.durationHours,
      location: eventLocation.trim() || defaultLocation,
      meetingId: linkedMeetingId,
      attendeeIds,
      color: LAYER_COLOR_MAP[safeLayer],
    });
    setCreateEventModalOpen(false);
  };

  const visibleEvents = calendarEvents
    .map((e) => ({
      event: e,
      visibility: getCalendarEventVisibility(currentUser, e, teams),
    }))
    .filter(({ event, visibility }) => {
      if (visibility === 'hidden') return false;
      if (visibility === 'busy') return calendarLayers.team;
      return calendarLayers[event.layer];
    });

  const userTeams = teams.filter((t) => isTeamMember(currentUser.id, t));
  const getPrimaryTeammateName = (ev: CalendarEvent) => {
    const sharedAttendee = ev.attendeeIds.find((uid) =>
      userTeams.some((t) => isTeamMember(uid, t))
    );
    return sharedAttendee ? getUserById(sharedAttendee).name : 'Teammate';
  };

  const offsetMap = {
    'SGT (UTC+8)': 1,
    'UTC (UTC+0)': -7,
    'PST (UTC-8)': -15,
  };
  const tzOffset = offsetMap[secondaryTimezone];

  const formatSecondaryHour = (wibHour: number) => {
    const h = (wibHour + tzOffset + 24) % 24;
    return `${String(h).padStart(2, '0')}:00`;
  };

  const smartDayIndex = Math.min(TODAY_DAY_INDEX + 2, WORK_DAYS.length - 1);
  const smartStartHour = 14;
  const smartSlotLabel = `${WORK_DAYS[smartDayIndex]?.label ?? 'Wed'} ${formatHour(smartStartHour)}`;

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

    addCalendarEvent({
      title: isGuest
        ? 'Copilot Smart Slot: Enterprise Pilot Sync'
        : `Copilot Smart Slot: ${currentUser.departmentName} Sync`,
      layer: 'team',
      dayIndex: smartDayIndex,
      startHour: smartStartHour,
      durationHours: 1,
      location: isGuest ? 'External Video Room · Auto-booked' : 'Video Meeting · Auto-booked',
      meetingId: viewableMeeting?.id,
      agendaDocId: viewableAgenda?.id,
      attendeeIds,
      color: 'sky',
      isAiScheduled: true,
    });
    setSmartScheduledByUser((prev) => ({ ...prev, [currentUser.id]: true }));
  };

  const resolvedLayerForSelect: CalendarLayer =
    isGuest && eventLayer === 'rooms' ? 'team' : eventLayer;

  return (
    <div className="h-full flex flex-col bg-background">
      {/* Flush h-14 Header */}
      <header className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex items-center gap-2">
            <CalendarIcon className="h-5 w-5 text-primary shrink-0" />
            <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground">Work Week</h1>
          </div>
          <span className="text-xs text-muted-foreground tabular-nums">{WORK_WEEK_FULL_RANGE_LABEL}</span>
          <span className="hidden md:inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2.5 py-0.5 text-xs font-mono text-muted-foreground tabular-nums">
            <Clock className="h-3.5 w-3.5 text-primary" />
            Local + {secondaryTimezone}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <Button
            variant={smartScheduled ? 'outline' : 'copilot'}
            size="md"
            disabled={smartScheduled}
            onClick={handleSmartSchedule}
            className={
              smartScheduled
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 opacity-100'
                : ''
            }
          >
            {smartScheduled ? <Check className="h-4 w-4" /> : <Sparkles className="h-4 w-4" />}
            {smartScheduled ? `Smart Slot Added (${smartSlotLabel})` : 'Copilot Smart Schedule'}
          </Button>
          <Button
            variant="default"
            size="md"
            onClick={handleOpenNewEvent}
            className="shrink-0"
          >
            <Plus className="h-4 w-4" />
            <span>New Event</span>
          </Button>
        </div>
      </header>

      {/* Multi-Timezone Work Week Grid */}
      <div className="flex-1 overflow-auto relative bg-background pb-24">
        <div className="min-w-[780px]">
          {/* Sticky Day Header */}
          <div className="sticky top-0 z-10 grid grid-cols-[112px_repeat(5,1fr)] border-b border-border bg-card/95 backdrop-blur-xs">
            <div className="px-3 py-2.5 border-r border-border flex items-center justify-between text-xs font-mono font-medium text-muted-foreground tabular-nums">
              <span>{secondaryTimezone.split(' ')[0]}</span>
              <span>LOC</span>
            </div>
            {WORK_DAYS.map((d) => (
              <div
                key={d.date}
                className={`px-3 py-2 border-r border-border last:border-r-0 ${
                  d.isToday ? 'bg-primary/[0.04]' : ''
                }`}
              >
                <span className="text-xs font-medium text-muted-foreground">{d.label}</span>
                <div className="flex items-center gap-1.5 mt-0.5">
                  <span
                    className={`text-sm font-semibold tabular-nums ${
                      d.isToday ? 'text-primary' : 'text-foreground'
                    }`}
                  >
                    {d.date}
                  </span>
                  {d.isToday && (
                    <span className="rounded bg-primary px-1.5 py-0.5 text-[10px] font-semibold text-primary-foreground">
                      TODAY
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>

          {/* Grid Body */}
          <div className="grid grid-cols-[112px_repeat(5,1fr)] relative">
            {/* Dual-Timezone Time Axis */}
            <div className="border-r border-border bg-muted/25">
              {WORK_HOURS.map((h) => (
                <div
                  key={h}
                  className="h-16 px-3 pt-1.5 border-b border-border flex justify-between text-xs font-mono text-muted-foreground tabular-nums"
                >
                  <span className="opacity-75">{formatSecondaryHour(h)}</span>
                  <span className="font-semibold text-foreground/80">
                    {formatHour(h)}
                  </span>
                </div>
              ))}
            </div>

            {/* 5 Work Week Columns */}
            {WORK_DAYS.map((d, dayIdx) => {
              const dayItems = visibleEvents
                .filter(({ event }) => event.dayIndex === dayIdx)
                .sort((a, b) => {
                  if (a.event.startHour !== b.event.startHour) {
                    return a.event.startHour - b.event.startHour;
                  }
                  return a.visibility === 'full' ? -1 : 1;
                });

              // Compute simple overlap columns so Free/Busy blocks never hide full events
              const positioned = dayItems.map((item, idx) => {
                const startA = item.event.startHour;
                const endA = startA + item.event.durationHours;
                const overlaps = dayItems.filter((other) => {
                  const startB = other.event.startHour;
                  const endB = startB + other.event.durationHours;
                  return startA < endB && startB < endA;
                });
                const colCount = overlaps.length;
                const colIdx = overlaps.findIndex((o) => o.event.id === item.event.id);
                return { ...item, idx, colCount, colIdx };
              });

              return (
                <div
                  key={d.date}
                  className={`relative border-r border-border last:border-r-0 ${
                    d.isToday ? 'bg-primary/[0.015]' : ''
                  }`}
                >
                  {WORK_HOURS.map((h) => (
                    <div key={h} className="h-16 border-b border-border/70" />
                  ))}

                  {positioned.map(({ event: ev, visibility, colCount, colIdx }) => {
                    const clampedSlot = clampEventSlot(ev.startHour, ev.durationHours);
                    const rawTopPx = (clampedSlot.startHour - WORK_DAY_START_HOUR) * HOUR_HEIGHT + 3;
                    const topPx = Math.min(rawTopPx, MAX_GRID_HEIGHT - 28);
                    const availableHeight = Math.max(26, MAX_GRID_HEIGHT - topPx - 2);
                    const heightPx = Math.min(
                      Math.max(
                        clampedSlot.durationHours * HOUR_HEIGHT - 6,
                        Math.min(46, availableHeight)
                      ),
                      availableHeight
                    );
                    const isCompactSlot = heightPx < 40;
                    const isOpen = selectedEventId === ev.id;
                    const isBusyOnly = visibility === 'busy';
                    const teammateName = isBusyOnly ? getPrimaryTeammateName(ev) : '';
                    const widthPct = 100 / colCount;
                    const leftStyle =
                      colCount > 1 ? `calc(${colIdx * widthPct}% + 4px)` : '6px';
                    const widthStyle =
                      colCount > 1 ? `calc(${widthPct}% - 8px)` : 'calc(100% - 12px)';

                    return (
                      <Popover.Root
                        key={ev.id}
                        open={isOpen}
                        onOpenChange={(open) => setSelectedEventId(open ? ev.id : null)}
                      >
                        <Popover.Trigger
                          style={{
                            top: `${topPx}px`,
                            height: `${heightPx}px`,
                            left: leftStyle,
                            width: widthStyle,
                          }}
                          className={`absolute rounded-md border pl-3 pr-2 text-left transition-[transform,border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.985] overflow-hidden cursor-pointer ${
                            isCompactSlot ? 'py-0.5 flex items-center justify-between gap-1.5' : 'py-1.5'
                          } ${
                            isBusyOnly
                              ? 'border-border bg-muted/65 text-muted-foreground hover:border-foreground/30'
                              : COLOR_STYLES[ev.color]
                          }`}
                        >
                          <span
                            className={`absolute left-1 top-1.5 bottom-1.5 w-0.5 rounded-full ${
                              isBusyOnly ? 'bg-muted-foreground/45' : COLOR_BAR[ev.color]
                            }`}
                          />
                          {isCompactSlot ? (
                            <>
                              <span className="text-xs font-semibold truncate inline-flex items-center gap-1 min-w-0">
                                {isBusyOnly && <Lock className="h-3 w-3 shrink-0 opacity-75" />}
                                <span className="truncate">
                                  {isBusyOnly ? `Busy · ${teammateName}` : ev.title}
                                </span>
                              </span>
                              <span className="text-[11px] text-muted-foreground shrink-0 tabular-nums">
                                {formatHour(clampedSlot.startHour)}
                              </span>
                            </>
                          ) : (
                            <>
                              <div className="flex items-center justify-between gap-1">
                                <span className="text-xs font-semibold truncate inline-flex items-center gap-1">
                                  {isBusyOnly && <Lock className="h-3 w-3 shrink-0 opacity-75" />}
                                  <span className="truncate">
                                    {isBusyOnly ? `Busy · ${teammateName}` : ev.title}
                                  </span>
                                </span>
                                {!isBusyOnly && ev.isAiScheduled && (
                                  <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary" />
                                )}
                              </div>
                              <p className="text-xs text-muted-foreground truncate tabular-nums">
                                {formatHour(clampedSlot.startHour)} ·{' '}
                                {isBusyOnly ? 'Free/Busy only' : ev.location}
                              </p>
                            </>
                          )}
                        </Popover.Trigger>

                        <Popover.Portal>
                          <Popover.Positioner side="right" sideOffset={8} align="start" className="z-40">
                            <Popover.Popup className="w-80 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-4 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
                              {isBusyOnly ? (
                                <>
                                  <div className="flex items-start justify-between gap-2">
                                    <div className="min-w-0">
                                      <span className="inline-flex items-center gap-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                                        <Lock className="h-3 w-3" />
                                        Team Free/Busy
                                      </span>
                                      <h3 className="text-sm font-semibold text-foreground mt-0.5 leading-snug">
                                        Busy · {teammateName}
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
                                    {WORK_DAYS[ev.dayIndex]?.label} {WORK_DAYS[ev.dayIndex]?.date} ·{' '}
                                    {formatHour(ev.startHour)} ({ev.durationHours}h)
                                  </p>
                                  <p className="mt-2.5 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground leading-relaxed">
                                    Only Free/Busy availability is shared across teammates. Event title, location, attendees, and notes remain private.
                                  </p>
                                </>
                              ) : (
                                <>
                                  <div className="flex items-start justify-between gap-2">
                                    <div className="min-w-0">
                                      <span className="text-xs font-semibold uppercase tracking-wider text-primary">
                                        {ev.layer} Calendar
                                      </span>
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
                                    {WORK_DAYS[ev.dayIndex]?.label} {WORK_DAYS[ev.dayIndex]?.date} ·{' '}
                                    {formatHour(ev.startHour)} ({ev.durationHours}h)
                                  </p>
                                  {ev.location && (
                                    <p className="text-sm text-foreground/85 mt-1">{ev.location}</p>
                                  )}

                                  <div className="mt-3 flex items-center gap-1.5 flex-wrap">
                                    {ev.attendeeIds.map((uid) => (
                                      <UserAvatar key={uid} user={getUserById(uid)} size="xs" />
                                    ))}
                                  </div>

                                  {(() => {
                                    const linkedMeeting = ev.meetingId
                                      ? meetings.find((m) => m.id === ev.meetingId)
                                      : undefined;
                                    const canJoinMeeting = linkedMeeting
                                      ? canViewMeeting(currentUser, linkedMeeting)
                                      : false;
                                    const linkedAgenda = ev.agendaDocId
                                      ? assets.find((a) => a.id === ev.agendaDocId)
                                      : undefined;
                                    const canOpenAgenda = linkedAgenda
                                      ? canViewAsset(currentUser, linkedAgenda, spaces, teams)
                                      : false;

                                    if (!canJoinMeeting && !canOpenAgenda) return null;

                                    return (
                                      <div className="mt-3.5 pt-3 border-t border-border flex items-center gap-2">
                                        {canJoinMeeting && linkedMeeting && (
                                          <Button
                                            variant="default"
                                            size="sm"
                                            className="flex-1"
                                            onClick={() => {
                                              setSelectedEventId(null);
                                              navigateToEntity('meetings', linkedMeeting.id);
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
                                              setSelectedEventId(null);
                                              openWorkspaceAsset(linkedAgenda.id);
                                            }}
                                          >
                                            <FileText className="h-3.5 w-3.5" />
                                            Agenda
                                          </Button>
                                        )}
                                      </div>
                                    );
                                  })()}
                                </>
                              )}
                            </Popover.Popup>
                          </Popover.Positioner>
                        </Popover.Portal>
                      </Popover.Root>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* + New Event Dialog */}
      <Dialog open={createEventModalOpen} onOpenChange={setCreateEventModalOpen}>
        <DialogContent
          title="New Event"
          description="Schedule an event on your work week calendar."
          className="max-w-lg p-0 overflow-hidden max-h-[88vh] flex flex-col"
        >
          <form onSubmit={handleCreateEvent} className="flex flex-col flex-1 min-h-0 overflow-hidden">
            <div className="p-5 space-y-4 overflow-y-auto flex-1 min-h-0">
              <div className="space-y-1.5">
                <label htmlFor="new-event-title" className="text-xs font-medium text-foreground block">
                  Title
                </label>
                <input
                  id="new-event-title"
                  type="text"
                  autoFocus
                  required
                  value={eventTitle}
                  onChange={(e) => setEventTitle(e.target.value)}
                  placeholder="Q4 Launch Design Review"
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-foreground block">Day</span>
                  <Select
                    value={eventDayIndex}
                    onValueChange={setEventDayIndex}
                    options={DAY_OPTIONS}
                    aria-label="Event day"
                    className="w-full"
                  />
                </div>
                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-foreground block">Start Time</span>
                  <Select
                    value={eventStartHour}
                    onValueChange={handleStartHourChange}
                    options={START_TIME_OPTIONS}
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
                  <label htmlFor="new-event-location" className="text-xs font-medium text-foreground block">
                    Location / Room
                  </label>
                  <input
                    id="new-event-location"
                    type="text"
                    value={eventLocation}
                    onChange={(e) => setEventLocation(e.target.value)}
                    placeholder={
                      addVideoRoom && !isGuest
                        ? 'Achilles Video Room'
                        : isGuest
                          ? 'Virtual Meeting Link'
                          : 'Meeting Room A / Virtual Link'
                    }
                    className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
                  />
                </div>
              </div>

              {!isGuest && (
                <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/35 px-3.5 py-2.5">
                  <label htmlFor="new-event-video-room" className="flex items-center gap-2.5 min-w-0 cursor-pointer">
                    <div className="h-7 w-7 rounded-md border border-primary/25 bg-primary/10 text-primary flex items-center justify-center shrink-0">
                      <Video className="h-3.5 w-3.5" />
                    </div>
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-foreground">Add Achilles Video Room</p>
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
                  <span className="text-xs font-medium text-foreground">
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
              <Button type="submit" variant="default" size="sm" disabled={!eventTitle.trim()}>
                Schedule Event
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
};

