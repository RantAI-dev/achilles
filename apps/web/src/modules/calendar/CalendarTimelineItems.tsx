import React from 'react';
import { Popover } from '@base-ui/react/popover';
import { occurrenceKey } from './calendarOccurrence';
import type { RoomResponse } from '../../api/clients/calendar';
import { formatInstantRange, type CalendarBusyBlock, type CalendarViewEvent } from './calendarMappers';
import { BusyPopoverBody, EventPopoverBody } from './EventPopoverContent';
import { COLOR_BAR, COLOR_STYLES, TONE_BLOCK, TONE_BLOCK_NOW, toneClass } from '../../lib/calendarTone';
import {
  layoutSegments,
  segmentAriaLabel,
  segmentOnDate,
  segmentPopoverKey,
  segmentStartLabel,
  uniqueKeys,
  type CalendarSegment,
  type SegmentRange,
} from './calendarSegments';
import { CANCELLED_CHIP_CLASS, isCancelledEvent } from './cancelledEvent';
import { ONE_LINE_BELOW_PX, TimelineCardBody } from './TimelineCardBody';
import { foldCountText, foldLabel, stackedBoxes, type FoldEdge, type HourScale } from './hourScale';
import { escapedAttributeValue } from './useGridScroll';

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
  /** The current hour when this day is today, else null. */
  nowHour: number | null;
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
  nowHour,
}) => {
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
  const boxes = stackedBoxes(dayEntries.map((entry) => entry.segment), scale);
  const boxOf = new Map(dayEntries.map((entry, index) => [entry.segment, boxes[index]]));
  const layouts = layoutSegments(
    dayEntries.map((entry) => ({ id: entry.id, segment: entry.segment })),
    (segment) => boxOf.get(segment)!
  );
  // Two busy blocks of one person can share an id, so the popover keys are made unique by position.
  const triggerKeys = uniqueKeys(
    dayEntries.map((entry) => segmentPopoverKey(`${isDayView ? 'day' : 'week'}-${entry.id}`, entry.segment, dateIso))
  );
  const positioned = dayEntries.map((item, index) => ({
    item,
    box: boxes[index],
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
            className="absolute left-1.5 z-10 inline-flex h-5 max-w-[calc(100%-12px)] items-center overflow-hidden whitespace-nowrap rounded-full bg-background px-2 text-[11px] font-medium text-muted-foreground shadow-2xs ring-1 ring-border transition-colors duration-150 hover:text-foreground cursor-pointer tabular-nums"
          >
            {text}
          </button>
        );
      })}
      {positioned.map(({ item, box, triggerKey, colCount, colIdx }) => {
        const { topPx, heightPx } = box;
        const oneLine = heightPx < ONE_LINE_BELOW_PX;
        const isOpen = selectedEventKey === triggerKey;

        const widthPct = 100 / colCount;
        const leftStyle = `calc(${colIdx * widthPct}% + 3px)`;
        const widthStyle = `calc(${widthPct}% - 7px)`;

        const isBusyOnly = item.kind === 'busy';
        const ev = item.kind === 'event' ? item.event : null;
        const busy = item.kind === 'busy' ? item.busy : null;
        const room = ev?.roomId ? roomById.get(ev.roomId) : undefined;
        const cancelled = ev ? isCancelledEvent(ev) : false;
        // The event going on now is filled, as the now line crosses it.
        const running =
          ev !== null && !cancelled && nowHour !== null && nowHour >= item.segment.startHour && nowHour < item.segment.endHour;
        const displayTitle = busy ? `Busy · ${busy.ownerDisplayName}` : ev!.title;
        const ariaLabel = segmentAriaLabel(displayTitle, item.segment, item.range.startAt, timeZone);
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
                // On a phone the tab bar floats over the bottom of the grid.
                scrollMarginBottom: 'var(--phone-tab-clear, 0px)',
              }}
              onClick={(e) => e.stopPropagation()}
              className={`@container absolute z-10 flex flex-col justify-start rounded-[6px] pl-2.5 pr-2 text-left transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.985] overflow-hidden cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:z-20 ${
                oneLine ? '' : 'py-1'
              } ${
                isBusyOnly
                  ? `${toneClass('gray')} ${TONE_BLOCK}`
                  : cancelled
                    ? CANCELLED_CHIP_CLASS
                    : running
                      ? `${COLOR_BAR[ev!.color]} ${TONE_BLOCK_NOW}`
                      : COLOR_STYLES[ev!.color]
              } ${isOpen ? 'ring-2 ring-[var(--ce-bar,var(--ring))] shadow-lg' : ''
              }`}
            >
              <span aria-hidden="true" className="absolute inset-y-0 left-0 w-1 bg-[var(--ce-bar)]" />

              <TimelineCardBody
                title={displayTitle}
                filled={running}
                event={ev}
                room={room}
                oneLine={oneLine}
                startLabel={segmentStartLabel(item.segment, item.range, timeZone)}
                rangeLabel={
                  item.segment.continuesBefore && !isDayView
                    ? segmentStartLabel(item.segment, item.range, timeZone)
                    : formatInstantRange(item.range.startAt, item.range.endAt, timeZone)
                }
              />
            </Popover.Trigger>

            <Popover.Portal>
              <Popover.Positioner side="right" sideOffset={8} align="start" className="z-40">
                <Popover.Popup className="w-88 rounded-[14px] border border-border bg-popover text-popover-foreground shadow-lg p-4 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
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
