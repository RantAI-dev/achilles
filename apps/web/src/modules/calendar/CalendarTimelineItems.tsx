import React from 'react';
import { Popover } from '@base-ui/react/popover';
import { Building2, FileText, Lock, MapPin, Video } from 'lucide-react';
import { occurrenceKey } from './calendarOccurrence';
import type { RoomResponse } from '../../api/clients/calendar';
import { achillesConferenceOf } from '../../api/queries/useCalendar';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { clampEventSlot, formatHour } from '../../lib/schedule';
import { useAchilles } from '../../store/AchillesContext';
import type { CalendarBusyBlock, CalendarEventColor, CalendarViewEvent } from './calendarMappers';
import { BusyPopoverBody, EventPopoverBody } from './EventPopoverContent';
import { SeriesMark } from './SeriesMark';

export const COLOR_STYLES: Record<CalendarEventColor, string> = {
  blue: 'bg-primary/[0.08] border-primary/25 text-foreground hover:border-primary/45',
  emerald: 'bg-emerald-500/[0.08] border-emerald-500/25 text-foreground hover:border-emerald-500/45',
  amber: 'bg-amber-500/[0.08] border-amber-500/25 text-foreground hover:border-amber-500/45',
  sky: 'bg-sky-500/[0.08] border-sky-500/25 text-foreground hover:border-sky-500/45',
};

export const COLOR_BAR: Record<CalendarEventColor, string> = {
  blue: 'bg-primary',
  emerald: 'bg-emerald-500',
  amber: 'bg-amber-500',
  sky: 'bg-sky-500',
};

const HOUR_HEIGHT = 72;

type TimelineEntry =
  | { kind: 'event'; id: string; startHour: number; durationHours: number; event: CalendarViewEvent }
  | { kind: 'busy'; id: string; startHour: number; durationHours: number; busy: CalendarBusyBlock };

interface CalendarTimelineItemsProps {
  dateIso: string;
  isDayView: boolean;
  events: readonly CalendarViewEvent[];
  busyBlocks: readonly CalendarBusyBlock[];
  workStartHour: number;
  workEndHour: number;
  maxGridHeight: number;
  roomById: ReadonlyMap<string, RoomResponse>;
  selectedEventKey: string | null;
  onSelectEventKey: (key: string | null) => void;
  onEditEvent: (ev: CalendarViewEvent) => void;
}

export const CalendarTimelineItems: React.FC<CalendarTimelineItemsProps> = ({
  dateIso,
  isDayView,
  events,
  busyBlocks,
  workStartHour,
  workEndHour,
  maxGridHeight,
  roomById,
  selectedEventKey,
  onSelectEventKey,
  onEditEvent,
}) => {
  const { getUserById } = useAchilles();

  const dayEntries: TimelineEntry[] = [
    ...events
      .filter((ev) => !ev.isAllDay && ev.date === dateIso)
      .map(
        (ev): TimelineEntry => ({
          kind: 'event',
          id: occurrenceKey(ev),
          startHour: ev.startHour,
          durationHours: ev.durationHours,
          event: ev,
        })
      ),
    ...busyBlocks
      .filter((b) => b.date === dateIso)
      .map(
        (b): TimelineEntry => ({
          kind: 'busy',
          id: b.id,
          startHour: b.startHour,
          durationHours: b.durationHours,
          busy: b,
        })
      ),
  ].sort((a, b) => {
    if (a.startHour !== b.startHour) return a.startHour - b.startHour;
    return a.kind === 'event' ? -1 : 1;
  });

  const positioned = dayEntries.map((item) => {
    const startA = item.startHour;
    const endA = startA + item.durationHours;
    const overlaps = dayEntries.filter((other) => {
      const startB = other.startHour;
      const endB = startB + other.durationHours;
      return startA < endB && startB < endA;
    });
    const colCount = Math.max(1, overlaps.length);
    const colIdx = Math.max(
      0,
      overlaps.findIndex((o) => o.id === item.id)
    );
    return { item, colCount, colIdx };
  });

  return (
    <>
      {positioned.map(({ item, colCount, colIdx }) => {
        const clampedSlot = clampEventSlot(
          item.startHour,
          item.durationHours,
          workStartHour,
          workEndHour
        );
        const rawTopPx = (clampedSlot.startHour - workStartHour) * HOUR_HEIGHT + 2;
        const topPx = Math.min(Math.max(2, rawTopPx), maxGridHeight - 28);
        const availableHeight = Math.max(26, maxGridHeight - topPx - 2);
        const heightPx = Math.min(
          Math.max(clampedSlot.durationHours * HOUR_HEIGHT - 4, Math.min(32, availableHeight)),
          availableHeight
        );
        const isShortCard = isDayView ? heightPx < 52 : heightPx < 48;
        const isMultiHourDay = isDayView && heightPx >= 104;
        const triggerKey = `${isDayView ? 'day' : 'week'}-${item.id}`;
        const isOpen = selectedEventKey === triggerKey;

        const widthPct = 100 / colCount;
        const leftStyle = colCount > 1 ? `calc(${colIdx * widthPct}% + 4px)` : '6px';
        const widthStyle = colCount > 1 ? `calc(${widthPct}% - 8px)` : 'calc(100% - 12px)';

        const isBusyOnly = item.kind === 'busy';
        const ev = item.kind === 'event' ? item.event : null;
        const busy = item.kind === 'busy' ? item.busy : null;
        const room = ev?.roomId ? roomById.get(ev.roomId) : undefined;
        const hasConference = ev ? achillesConferenceOf(ev.conference) !== null : false;
        const displayTitle = busy ? `Busy · ${busy.ownerDisplayName}` : ev!.title;
        const titleNode = (
          <>
            {ev && <SeriesMark row={ev} />}
            {displayTitle}
          </>
        );

        return (
          <Popover.Root
            key={item.id}
            open={isOpen}
            onOpenChange={(open) => onSelectEventKey(open ? triggerKey : null)}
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
                  : COLOR_STYLES[ev!.color]
              }`}
            >
              <span
                className={`absolute left-1 ${
                  isShortCard ? 'top-1 bottom-1' : 'top-1.5 bottom-1.5'
                } w-0.5 rounded-full ${
                  isBusyOnly ? 'bg-muted-foreground/45' : COLOR_BAR[ev!.color]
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
                        <span className="truncate">{titleNode}</span>
                      </span>
                    </div>
                    {ev && (
                      <div className="flex items-center gap-1.5 shrink-0 text-[11px] text-muted-foreground">
                        {room && (
                          <span className="inline-flex items-center gap-1 rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-foreground max-w-[200px] leading-none">
                            <Building2 className="h-2.5 w-2.5 text-amber-600 dark:text-amber-400 shrink-0" />
                            <span className="truncate">{room.name}</span>
                          </span>
                        )}
                        {hasConference && <Video className="h-3 w-3 text-primary shrink-0" />}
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
                          {ev && hasConference && (
                            <span className="inline-flex items-center gap-0.5 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary leading-none">
                              <Video className="h-2.5 w-2.5" />
                              Video
                            </span>
                          )}
                          {ev && ev.agendaDocId && (
                            <span className="inline-flex items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground leading-none">
                              <FileText className="h-2.5 w-2.5" />
                              Agenda
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 mt-1 min-w-0">
                          {isBusyOnly && <Lock className="h-3.5 w-3.5 shrink-0 opacity-75" />}
                          <span className="text-sm font-semibold truncate leading-snug">
                            {titleNode}
                          </span>
                        </div>
                      </div>
                      {ev && room && (
                        <span className="inline-flex items-center gap-1 rounded border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-foreground shrink-0">
                          <Building2 className="h-3 w-3 text-amber-600 dark:text-amber-400 shrink-0" />
                          <span className="truncate max-w-[280px]">
                            {room.name} · {room.floor}
                          </span>
                        </span>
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
                              {ev!.location || `${room.name} · ${room.floor}`}
                            </span>
                          </>
                        ) : (
                          <>
                            <MapPin className="h-3 w-3 text-muted-foreground shrink-0" />
                            <span className="truncate">{ev!.location || 'Scheduled'}</span>
                          </>
                        )}
                      </span>

                      {ev && ev.attendees.length > 0 && (
                        <div className="flex items-center gap-2 shrink-0">
                          <div className="flex items-center -space-x-1.5">
                            {ev.attendees.slice(0, 4).map((att) => (
                              <UserAvatar
                                key={att.userId}
                                user={getUserById(att.userId)}
                                size="xs"
                                className="ring-2 ring-card rounded-full"
                              />
                            ))}
                          </div>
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
                        {ev && hasConference && (
                          <span className="inline-flex items-center gap-0.5 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary leading-none shrink-0">
                            <Video className="h-2.5 w-2.5" />
                            Video
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 mt-0.5 min-w-0">
                        <span className="text-sm font-semibold truncate leading-snug inline-flex items-center gap-1.5 min-w-0">
                          {isBusyOnly && <Lock className="h-3 w-3 shrink-0 opacity-75" />}
                          <span className="truncate">{titleNode}</span>
                        </span>
                        {ev && !room && ev.location && (
                          <span className="text-xs text-muted-foreground truncate leading-snug hidden sm:inline">
                            · {ev.location}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                )
              ) : isShortCard ? (
                <div className="h-full flex items-center justify-between gap-1.5 min-w-0">
                  <span className="text-xs font-semibold truncate inline-flex items-center gap-1 min-w-0 leading-none">
                    {isBusyOnly && <Lock className="h-3 w-3 shrink-0 opacity-75" />}
                    <span className="truncate">{titleNode}</span>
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
                        <span className="truncate">{titleNode}</span>
                      </span>
                    </div>
                    <div className="flex items-center gap-1 mt-0.5 text-[11px] text-muted-foreground truncate tabular-nums leading-tight">
                      <span className="shrink-0">{formatHour(clampedSlot.startHour)}</span>
                      {ev && room ? (
                        <span className="inline-flex items-center gap-1 truncate text-foreground/80">
                          <span>·</span>
                          <Building2 className="h-2.5 w-2.5 shrink-0 text-amber-600 dark:text-amber-400" />
                          <span className="truncate">{room.name}</span>
                        </span>
                      ) : (
                        <span className="truncate">
                          · {isBusyOnly ? 'Free/Busy only' : ev!.location || 'Scheduled'}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </Popover.Trigger>

            <Popover.Portal>
              <Popover.Positioner side="right" sideOffset={8} align="start" className="z-40">
                <Popover.Popup className="w-80 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-4 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
                  {busy ? (
                    <BusyPopoverBody busy={busy} />
                  ) : (
                    <EventPopoverBody
                      event={ev!}
                      roomById={roomById}
                      onClose={() => onSelectEventKey(null)}
                      onEdit={onEditEvent}
                    />
                  )}
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>
        );
      })}
    </>
  );
};
