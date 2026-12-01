import React, { useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import {
  Calendar as CalendarIcon,
  Check,
  Clock,
  FileText,
  Sparkles,
  Video,
  X,
} from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import type { CalendarEvent } from '../../types/achilles';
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
    calendarLayers,
    calendarEvents,
    addCalendarEvent,
    secondaryTimezone,
    getUserById,
    navigateToEntity,
    openWorkspaceAsset,
  } = useAchilles();

  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [smartScheduled, setSmartScheduled] = useState(false);

  const visibleEvents = calendarEvents.filter((e) => calendarLayers[e.layer]);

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
    addCalendarEvent({
      title: 'Copilot Smart Slot: Q4 Launch Sync',
      layer: 'team',
      dayIndex: 2,
      startHour: 14,
      durationHours: 1,
      location: 'Video Meeting · Auto-booked',
      meetingId: 'mtg-1',
      agendaDocId: 'asset-doc-1',
      attendeeIds: ['u-alex', 'u-jordan', 'u-maya', 'u-chris'],
      color: 'sky',
      isAiScheduled: true,
    });
    setSmartScheduled(true);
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
              const dayEvents = visibleEvents.filter((e) => e.dayIndex === dayIdx);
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

                  {dayEvents.map((ev) => {
                    const topPx = (ev.startHour - 9) * 64 + 3;
                    const heightPx = Math.max(ev.durationHours * 64 - 6, 46);
                    const isOpen = selectedEventId === ev.id;
                    return (
                      <Popover.Root
                        key={ev.id}
                        open={isOpen}
                        onOpenChange={(open) => setSelectedEventId(open ? ev.id : null)}
                      >
                        <Popover.Trigger
                          style={{ top: `${topPx}px`, height: `${heightPx}px` }}
                          className={`absolute left-1.5 right-1.5 rounded-md border pl-3 pr-2 py-1.5 text-left transition-[transform,border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.985] overflow-hidden cursor-pointer ${COLOR_STYLES[ev.color]}`}
                        >
                          <span
                            className={`absolute left-1 top-1.5 bottom-1.5 w-0.5 rounded-full ${COLOR_BAR[ev.color]}`}
                          />
                          <div className="flex items-center justify-between gap-1">
                            <span className="text-xs font-semibold truncate">{ev.title}</span>
                            {ev.isAiScheduled && (
                              <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary" />
                            )}
                          </div>
                          <p className="text-xs text-muted-foreground truncate tabular-nums">
                            {String(ev.startHour).padStart(2, '0')}:00 · {ev.location}
                          </p>
                        </Popover.Trigger>

                        <Popover.Portal>
                          <Popover.Positioner side="right" sideOffset={8} align="start" className="z-40">
                            <Popover.Popup className="w-80 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-4 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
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

                              <div className="mt-3.5 pt-3 border-t border-border flex items-center gap-2">
                                <Button
                                  variant="default"
                                  size="sm"
                                  className="flex-1"
                                  onClick={() => {
                                    setSelectedEventId(null);
                                    navigateToEntity('meetings', ev.meetingId ?? 'mtg-1');
                                  }}
                                >
                                  <Video className="h-3.5 w-3.5" />
                                  Join Meeting
                                </Button>
                                {ev.agendaDocId && (
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => {
                                      const docId = ev.agendaDocId!;
                                      setSelectedEventId(null);
                                      openWorkspaceAsset(docId);
                                    }}
                                  >
                                    <FileText className="h-3.5 w-3.5" />
                                    Agenda
                                  </Button>
                                )}
                              </div>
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
