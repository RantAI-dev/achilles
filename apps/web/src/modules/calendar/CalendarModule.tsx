import React, { useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import {
  Calendar as CalendarIcon,
  Check,
  Clock,
  FileText,
  Lock,
  Sparkles,
  Video,
  X,
} from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import type { CalendarEvent } from '../../types/achilles';
import {
  canViewAsset,
  canViewMeeting,
  getCalendarEventVisibility,
  getCollaboratorIdsForGuest,
  isTeamMember,
} from '../../lib/permissions';
import { Button } from '../../components/ui/button';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';

const DAYS = [
  { label: 'Mon', date: 'Nov 30', isToday: true },
  { label: 'Tue', date: 'Dec 1', isToday: false },
  { label: 'Wed', date: 'Dec 2', isToday: false },
  { label: 'Thu', date: 'Dec 3', isToday: false },
  { label: 'Fri', date: 'Dec 4', isToday: false },
];

const HOURS = [9, 10, 11, 12, 13, 14, 15, 16, 17];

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

export const CalendarModule: React.FC = () => {
  const {
    currentUser,
    teams,
    channels,
    projects,
    spaces,
    assets,
    meetings,
    calendarLayers,
    calendarEvents,
    addCalendarEvent,
    secondaryTimezone,
    getUserById,
    navigateToEntity,
    openWorkspaceAsset,
  } = useAchilles();

  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [smartScheduledByUser, setSmartScheduledByUser] = useState<Record<string, boolean>>({});
  const smartScheduled = Boolean(smartScheduledByUser[currentUser.id]);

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

  const handleSmartSchedule = () => {
    const isGuest = currentUser.orgRole === 'guest';
    const viewableMeeting = meetings.find((m) => canViewMeeting(currentUser, m));
    const viewableAgenda = assets.find(
      (a) => a.type === 'doc' && canViewAsset(currentUser, a, spaces, teams)
    );

    let attendeeIds: string[];
    if (isGuest) {
      const collaborators = Array.from(
        getCollaboratorIdsForGuest(currentUser, channels, projects, spaces, teams)
      );
      const primaryContact = collaborators.includes('u-alex')
        ? 'u-alex'
        : collaborators[0];
      attendeeIds = primaryContact ? [currentUser.id, primaryContact] : [currentUser.id];
    } else {
      const teammateIds = Array.from(
        new Set(userTeams.flatMap((t) => [t.leadId, ...t.memberIds]))
      )
        .filter((id) => id !== currentUser.id)
        .slice(0, 2);
      attendeeIds = Array.from(new Set([currentUser.id, ...teammateIds]));
    }

    addCalendarEvent({
      title: isGuest
        ? 'Copilot Smart Slot: Enterprise Pilot Sync'
        : `Copilot Smart Slot: ${currentUser.departmentName} Sync`,
      layer: 'team',
      dayIndex: 2,
      startHour: 14,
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

  return (
    <div className="h-full flex flex-col bg-background">
      {/* Flush h-14 Header */}
      <header className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex items-center gap-2">
            <CalendarIcon className="h-5 w-5 text-primary shrink-0" />
            <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground">Work Week</h1>
          </div>
          <span className="text-xs text-muted-foreground tabular-nums">Nov 30 – Dec 4, 2026</span>
          <span className="hidden md:inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2.5 py-0.5 text-xs font-mono text-muted-foreground tabular-nums">
            <Clock className="h-3.5 w-3.5 text-primary" />
            Local + {secondaryTimezone}
          </span>
        </div>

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
          {smartScheduled ? 'Smart Slot Added (Wed 14:00)' : 'Copilot Smart Schedule'}
        </Button>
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
            {DAYS.map((d) => (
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
              {HOURS.map((h) => (
                <div
                  key={h}
                  className="h-16 px-3 pt-1.5 border-b border-border flex justify-between text-xs font-mono text-muted-foreground tabular-nums"
                >
                  <span className="opacity-75">{formatSecondaryHour(h)}</span>
                  <span className="font-semibold text-foreground/80">
                    {String(h).padStart(2, '0')}:00
                  </span>
                </div>
              ))}
            </div>

            {/* 5 Work Week Columns */}
            {DAYS.map((d, dayIdx) => {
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
                  {HOURS.map((h) => (
                    <div key={h} className="h-16 border-b border-border/70" />
                  ))}

                  {positioned.map(({ event: ev, visibility, colCount, colIdx }) => {
                    const topPx = (ev.startHour - 9) * 64 + 3;
                    const heightPx = Math.max(ev.durationHours * 64 - 6, 46);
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
                          className={`absolute rounded-md border pl-3 pr-2 py-1.5 text-left transition-[transform,border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.985] overflow-hidden cursor-pointer ${
                            isBusyOnly
                              ? 'border-dashed border-border bg-muted/60 text-muted-foreground hover:border-foreground/30'
                              : COLOR_STYLES[ev.color]
                          }`}
                        >
                          <span
                            className={`absolute left-1 top-1.5 bottom-1.5 w-0.5 rounded-full ${
                              isBusyOnly ? 'bg-muted-foreground/45' : COLOR_BAR[ev.color]
                            }`}
                          />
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
                            {String(ev.startHour).padStart(2, '0')}:00 ·{' '}
                            {isBusyOnly ? 'Free/Busy only' : ev.location}
                          </p>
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
                                        className="h-8 w-8 shrink-0 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors cursor-pointer active:scale-[0.97]"
                                      >
                                        <X className="h-4 w-4" />
                                      </Popover.Close>
                                    </Tooltip>
                                  </div>
                                  <p className="mt-1.5 text-xs text-muted-foreground tabular-nums">
                                    {DAYS[ev.dayIndex]?.label} {DAYS[ev.dayIndex]?.date} ·{' '}
                                    {String(ev.startHour).padStart(2, '0')}:00 ({ev.durationHours}h)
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
                                        className="h-8 w-8 shrink-0 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors cursor-pointer active:scale-[0.97]"
                                      >
                                        <X className="h-4 w-4" />
                                      </Popover.Close>
                                    </Tooltip>
                                  </div>

                                  <p className="mt-1.5 text-xs text-muted-foreground tabular-nums">
                                    {DAYS[ev.dayIndex]?.label} {DAYS[ev.dayIndex]?.date} ·{' '}
                                    {String(ev.startHour).padStart(2, '0')}:00 ({ev.durationHours}h)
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
    </div>
  );
};
