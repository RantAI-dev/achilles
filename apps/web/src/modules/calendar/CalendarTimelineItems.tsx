import React from 'react';
import { Popover } from '@base-ui/react/popover';
import { Building2, FileText, Lock, MapPin, Video } from 'lucide-react';
import { occurrenceKey } from './calendarOccurrence';
import type { RoomResponse } from '../../api/clients/calendar';
import { achillesConferenceOf } from '../../api/queries/useCalendar';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { useAchilles } from '../../store/AchillesContext';
import type { CalendarBusyBlock, CalendarViewEvent } from './calendarMappers';
import { BusyPopoverBody, EventPopoverBody } from './EventPopoverContent';
import { SeriesMark } from './SeriesMark';
import { COLOR_BAR, COLOR_STYLES, TONE_BLOCK, TONE_BLOCK_ON, toneClass } from '../../lib/calendarTone';
import {
  layoutSegments,
  segmentAriaLabel,
  segmentOnDate,
  segmentPopoverKey,
  segmentStartLabel,
  spacedInstantRange,
  uniqueKeys,
  type CalendarSegment,
  type SegmentRange,
} from './calendarSegments';
import { CancelledEventBadge } from './CancelledEventBadge';
import { foldLabel, scaledBox, type FoldEdge, type HourScale } from './hourScale';
import { escapedAttributeValue } from './useGridScroll';

/** "2 events", "1 busy", "1 event · 2 busy": what a folded run holds. */
export function foldCountText(events: number, busy: number): string {
  const parts: string[] = [];
  if (events > 0) parts.push(`${events} ${events === 1 ? 'event' : 'events'}`);
  if (busy > 0) parts.push(`${busy} busy`);
  return parts.join(' · ');
}
import { CANCELLED_CHIP_CLASS, isCancelledEvent } from './cancelledEvent';

export { COLOR_BAR, COLOR_STYLES };

export function clampedWorkHours(workStartHour: number, workEndHour: number): [number, number] {
  const start = Math.min(24, Math.max(0, workStartHour));
  const end = Math.min(24, Math.max(0, workEndHour));
  return [start, Math.max(start, end)];
}

/**
 * Shaded bands over the hours outside working hours; they never catch clicks. They sit at -z-10 in
 * their isolated body, under the slots: a slot is not positioned, so a band at z-auto covers it.
 */
export const OutsideHoursBands: React.FC<{ scale: HourScale }> = ({ scale }) => {
  const { workStartHour: start, workEndHour: end } = scale;
  return (
    <>
      {start > 0 && (
        <div
          aria-hidden="true"
          data-outside-hours-band
          className="pointer-events-none absolute -z-10 inset-x-0 top-0 bg-muted"
          style={{ height: `${scale.y(start)}px` }}
        />
      )}
      {end < 24 && (
        <div
          aria-hidden="true"
          data-outside-hours-band
          className="pointer-events-none absolute -z-10 inset-x-0 bg-muted"
          style={{ top: `${scale.y(end)}px`, height: `${scale.totalPx - scale.y(end)}px` }}
        />
      )}
    </>
  );
};

/** The working-hours tint of a non-working day: the same shade as the bands, between them. */
export const WorkingHoursTint: React.FC<{ scale: HourScale }> = ({ scale }) => {
  const { workStartHour: start, workEndHour: end } = scale;
  if (end <= start) return null;
  return (
    <div
      aria-hidden="true"
      data-working-tint
      className="pointer-events-none absolute -z-10 inset-x-0 bg-muted"
      style={{ top: `${scale.y(start)}px`, height: `${scale.y(end) - scale.y(start)}px` }}
    />
  );
};

type TimelineEntry =
  | { kind: 'event'; id: string; segment: CalendarSegment; range: SegmentRange; event: CalendarViewEvent }
  | { kind: 'busy'; id: string; segment: CalendarSegment; range: SegmentRange; busy: CalendarBusyBlock };

interface CalendarTimelineItemsProps {
  dateIso: string;
  isDayView: boolean;
  events: readonly CalendarViewEvent[];
  busyBlocks: readonly CalendarBusyBlock[];
  timeZone: string;
  roomById: ReadonlyMap<string, RoomResponse>;
  selectedEventKey: string | null;
  onSelectEventKey: (key: string | null) => void;
  onEditEvent: (ev: CalendarViewEvent) => void;
  scale: HourScale;
  onToggleFold: (edge: FoldEdge) => void;
}

export const CalendarTimelineItems: React.FC<CalendarTimelineItemsProps> = ({
  dateIso,
  isDayView,
  events,
  busyBlocks,
  timeZone,
  roomById,
  selectedEventKey,
  onSelectEventKey,
  onEditEvent,
  scale,
  onToggleFold,
}) => {
  const { getUserById } = useAchilles();

  const dayEntries: TimelineEntry[] = [];
  for (const ev of events) {
    if (ev.isAllDay) continue;
    const segment = segmentOnDate(ev, dateIso, timeZone);
    if (segment) dayEntries.push({ kind: 'event', id: occurrenceKey(ev), segment, range: ev, event: ev });
  }
  for (const busy of busyBlocks) {
    const segment = segmentOnDate(busy, dateIso, timeZone);
    if (segment) dayEntries.push({ kind: 'busy', id: busy.id, segment, range: busy, busy });
  }
  dayEntries.sort((a, b) => {
    if (a.segment.startHour !== b.segment.startHour) return a.segment.startHour - b.segment.startHour;
    return a.kind === 'event' ? -1 : 1;
  });

  // Items wholly inside a folded run are counted on the fold instead of drawn.
  // Events and busy blocks are counted apart: a busy block on someone's calendar is not an event.
  const folded: Record<FoldEdge, { events: number; busy: number; firstId: string | null }> = {
    early: { events: 0, busy: 0, firstId: null },
    late: { events: 0, busy: 0, firstId: null },
  };
  for (let i = dayEntries.length - 1; i >= 0; i--) {
    const edge = scale.isFolded(dayEntries[i].segment);
    if (edge) {
      folded[edge][dayEntries[i].kind === 'busy' ? 'busy' : 'events'] += 1;
      // Entries are sorted by start, so the last one written is the earliest in the run.
      folded[edge].firstId = dayEntries[i].id;
      dayEntries.splice(i, 1);
    }
  }

  // Columns come from the boxes as drawn, so blocks clipped to a fold edge never overlap on screen.
  const layouts = layoutSegments(
    dayEntries.map((entry) => ({ id: entry.id, segment: entry.segment })),
    (segment) => scaledBox(segment, scale)
  );
  // Two busy blocks of one person can share an id, so the popover keys are made unique by position.
  const triggerKeys = uniqueKeys(
    dayEntries.map((entry) => segmentPopoverKey(`${isDayView ? 'day' : 'week'}-${entry.id}`, entry.segment, dateIso))
  );
  const positioned = dayEntries.map((item, index) => ({
    item,
    triggerKey: triggerKeys[index],
    colCount: layouts[index].columns,
    colIdx: layouts[index].column,
  }));

  return (
    <>
      {(['early', 'late'] as const).map((edge) => {
        const fold = scale[edge];
        const count = folded[edge];
        if (!fold || count.events + count.busy === 0) return null;
        const text = foldCountText(count.events, count.busy);
        const firstId = count.firstId;
        return (
          <button
            key={`folded-${edge}`}
            type="button"
            aria-expanded={false}
            onClick={(e) => {
              const column = e.currentTarget.parentElement;
              onToggleFold(edge);
              // Once the run is open, focus and show the first item it held, so the keyboard and the
              // eye both land on what the pill promised.
              requestAnimationFrame(() => {
                const target = firstId
                  ? column?.querySelector<HTMLElement>(`[data-entry-id="${escapedAttributeValue(firstId)}"]`)
                  : null;
                if (!target) return;
                target.focus({ preventScroll: true });
                target.scrollIntoView?.({ block: 'nearest' });
              });
            }}
            aria-label={`${text} at ${foldLabel(fold)}. Show`}
            style={{ top: `${scale.y(fold.from) + 6}px` }}
            className="absolute left-1.5 z-10 inline-flex h-5 items-center rounded-full bg-background px-2 text-[11px] font-medium text-muted-foreground shadow-2xs ring-1 ring-border transition-colors duration-150 hover:text-foreground cursor-pointer tabular-nums"
          >
            {text}
          </button>
        );
      })}
      {positioned.map(({ item, triggerKey, colCount, colIdx }) => {
        const box = scaledBox(item.segment, scale);
        const topPx = box.topPx;
        const heightPx = box.heightPx;
        const isShortCard = isDayView ? heightPx < 52 : heightPx < 48;
        const isMultiHourDay = isDayView && heightPx >= 104;
        const isOpen = selectedEventKey === triggerKey;
        const spacedRange = spacedInstantRange(item.range.startAt, item.range.endAt, timeZone);

        const widthPct = 100 / colCount;
        const leftStyle = colCount > 1 ? `calc(${colIdx * widthPct}% + 4px)` : '6px';
        const widthStyle = colCount > 1 ? `calc(${widthPct}% - 8px)` : 'calc(100% - 12px)';

        const isBusyOnly = item.kind === 'busy';
        const ev = item.kind === 'event' ? item.event : null;
        const busy = item.kind === 'busy' ? item.busy : null;
        const room = ev?.roomId ? roomById.get(ev.roomId) : undefined;
        const cancelled = ev ? isCancelledEvent(ev) : false;
        const hasConference = ev && !cancelled ? achillesConferenceOf(ev.conference) !== null : false;
        const displayTitle = busy ? `Busy · ${busy.ownerDisplayName}` : ev!.title;
        const ariaLabel = segmentAriaLabel(displayTitle, item.segment, item.range.startAt, timeZone);
        const titleNode = (
          <span className="flex min-w-0 flex-1 items-center gap-1">
            {ev && <SeriesMark row={ev} className="h-2.5 w-2.5 shrink-0" />}
            <span
              className={`min-w-0 truncate ${cancelled ? 'line-through decoration-muted-foreground' : ''}`}
            >
              {displayTitle}
            </span>
            {cancelled && <CancelledEventBadge />}
          </span>
        );

        return (
          <Popover.Root
            key={triggerKey}
            open={isOpen}
            onOpenChange={(open) => onSelectEventKey(open ? triggerKey : null)}
          >
            <Popover.Trigger
              data-popover-key={triggerKey}
              data-entry-id={item.id}
              aria-label={ariaLabel}
              style={{
                top: `${topPx}px`,
                height: `${heightPx}px`,
                left: leftStyle,
                width: widthStyle,
                scrollMarginTop: 'var(--cal-sticky-header-height, 64px)',
              }}
              onClick={(e) => e.stopPropagation()}
              className={`@container absolute z-10 rounded-[5px] pl-2.5 pr-2 text-left transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.985] overflow-hidden cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:z-20 ${
                isShortCard ? 'py-0.5' : isDayView && !isMultiHourDay ? 'py-1' : 'py-1.5'
              } ${
                isBusyOnly
                  ? `${toneClass('gray')} ${isOpen ? TONE_BLOCK_ON : TONE_BLOCK}`
                  : cancelled
                    ? CANCELLED_CHIP_CLASS
                    : isOpen
                      ? `${COLOR_BAR[ev!.color]} ${TONE_BLOCK_ON}`
                      : COLOR_STYLES[ev!.color]
              }`}
            >
              <span aria-hidden="true" className="absolute inset-y-0 left-0 w-[3px] bg-[var(--ce-bar)]" />

              {isDayView ? (
                isShortCard ? (
                  <div className="h-full flex items-center justify-between gap-2 min-w-0">
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <span className="text-[11px] opacity-75 shrink-0 tabular-nums leading-none">
                        {spacedRange}
                      </span>
                      <span className="flex min-w-0 flex-1 items-center gap-1 text-xs font-semibold leading-none">
                        {isBusyOnly && <Lock className="h-3 w-3 shrink-0 opacity-75" />}
                        {titleNode}
                      </span>
                    </div>
                    {ev && (
                      <div className="flex items-center gap-1.5 shrink-0 text-[11px] opacity-75">
                        {room && (
                          <span className="inline-flex items-center gap-1 rounded bg-current/10 px-1.5 py-0.5 text-[10px] font-medium max-w-[200px] leading-none">
                            <Building2 className="h-2.5 w-2.5 shrink-0" />
                            <span className="truncate">{room.name}</span>
                          </span>
                        )}
                        {hasConference && <Video className="h-3 w-3 shrink-0" />}
                      </div>
                    )}
                  </div>
                ) : isMultiHourDay ? (
                  <div className="h-full flex flex-col justify-between gap-2 min-w-0 py-1">
                    <div className="flex items-start justify-between gap-3 min-w-0">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-[11px] opacity-75 tabular-nums leading-none">
                            {spacedRange}
                          </span>
                          {ev && hasConference && (
                            <span className="inline-flex items-center gap-0.5 rounded bg-current/10 px-1.5 py-0.5 text-[10px] font-medium leading-none">
                              <Video className="h-2.5 w-2.5" />
                              Video
                            </span>
                          )}
                          {ev && ev.agendaDocId && (
                            <span className="inline-flex items-center gap-0.5 rounded bg-current/10 px-1.5 py-0.5 text-[10px] font-medium leading-none">
                              <FileText className="h-2.5 w-2.5" />
                              Agenda
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 mt-1 min-w-0">
                          {isBusyOnly && <Lock className="h-3.5 w-3.5 shrink-0 opacity-75" />}
                          <span className="flex min-w-0 flex-1 items-center text-sm font-semibold leading-snug">
                            {titleNode}
                          </span>
                        </div>
                      </div>
                      {ev && room && (
                        <span className="inline-flex items-center gap-1 rounded bg-current/10 px-2 py-0.5 text-[11px] font-medium shrink-0">
                          <Building2 className="h-3 w-3 shrink-0" />
                          <span className="truncate max-w-[280px]">
                            {room.name} · {room.floor}
                          </span>
                        </span>
                      )}
                    </div>

                    <div className="flex items-center justify-between gap-3 text-xs opacity-75 min-w-0">
                      <span className="inline-flex items-center gap-1.5 truncate min-w-0">
                        {isBusyOnly ? (
                          <span>Free/Busy only · Availability shared</span>
                        ) : room ? (
                          <>
                            <Building2 className="h-3 w-3 opacity-75 shrink-0" />
                            <span className="truncate">
                              {ev!.location || `${room.name} · ${room.floor}`}
                            </span>
                          </>
                        ) : (
                          <>
                            <MapPin className="h-3 w-3 opacity-75 shrink-0" />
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
                        <span className="text-[11px] opacity-75 tabular-nums leading-none shrink-0">
                          {spacedRange}
                        </span>
                        {ev && hasConference && (
                          <span className="inline-flex items-center gap-0.5 rounded bg-current/10 px-1.5 py-0.5 text-[10px] font-medium leading-none shrink-0">
                            <Video className="h-2.5 w-2.5" />
                            Video
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 mt-0.5 min-w-0">
                        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-sm font-semibold leading-snug">
                          {isBusyOnly && <Lock className="h-3 w-3 shrink-0 opacity-75" />}
                          {titleNode}
                        </span>
                        {ev && !room && ev.location && (
                          <span className="text-xs opacity-75 truncate leading-snug hidden sm:inline">
                            · {ev.location}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                )
              ) : isShortCard ? (
                <div className="h-full flex items-center justify-between gap-1.5 min-w-0">
                  <span className="flex min-w-0 flex-1 items-center gap-1 text-xs font-semibold leading-none">
                    {isBusyOnly && <Lock className="h-3 w-3 shrink-0 opacity-75" />}
                    {titleNode}
                  </span>
                  <span className="text-[11px] opacity-75 shrink-0 tabular-nums leading-none">
                    {segmentStartLabel(item.segment, item.range, timeZone)}
                  </span>
                </div>
              ) : (
                <div className="h-full flex flex-col justify-between gap-1 min-w-0">
                  <div className="min-w-0">
                    <div className="flex items-center justify-between gap-1 min-w-0">
                      <span className="flex min-w-0 flex-1 items-center gap-1 text-xs font-semibold leading-tight">
                        {isBusyOnly && <Lock className="h-3 w-3 shrink-0 opacity-75" />}
                        {titleNode}
                      </span>
                    </div>
                    <div className="flex items-center gap-1 mt-0.5 text-[11px] opacity-75 truncate tabular-nums leading-tight">
                      <span className="shrink-0">{segmentStartLabel(item.segment, item.range, timeZone)}</span>
                      {ev && room ? (
                        <span className="inline-flex items-center gap-1 truncate ">
                          <span>·</span>
                          <Building2 className="h-2.5 w-2.5 shrink-0" />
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
                    <BusyPopoverBody busy={busy} viewerTimeZone={timeZone} />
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
