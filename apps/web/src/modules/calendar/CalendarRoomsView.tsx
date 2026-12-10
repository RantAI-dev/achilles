import React, { useMemo, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import NumberFlow from '@number-flow/react';
import { AlertTriangle, Building2, Lock, Plus, Users } from 'lucide-react';
import type { RoomResponse } from '../../api/clients/calendar';
import { RoomCoverThumb } from '../../components/rooms/RoomCoverThumb';
import { RoomMediaGallery } from '../../components/rooms/RoomMediaGallery';
import { RoomPhotosButton } from '../../components/rooms/RoomPhotosButton';
import { Button } from '../../components/ui/button';
import { clampEventSlot, formatHour, formatShortDate } from '../../lib/schedule';
import type { CreateEventPrefill } from '../../store/calendarUiStore';
import type { CompanyHoliday } from '../../types/achilles';
import { COLOR_STYLES } from './CalendarTimelineItems';
import type { CalendarRoomBooking, CalendarViewEvent } from './calendarMappers';
import { RoomEventPopoverBody } from './EventPopoverContent';

type CapacityFilter = 'any' | '4' | '6' | '10';

const CAPACITY_FILTER_OPTIONS: { value: CapacityFilter; label: string; minSeats: number }[] = [
  { value: 'any', label: 'Any', minSeats: 0 },
  { value: '4', label: '4+', minSeats: 4 },
  { value: '6', label: '6+', minSeats: 6 },
  { value: '10', label: '10+ seats', minSeats: 10 },
];

interface CalendarRoomsViewProps {
  selectedDate: string;
  todayIso: string;
  hours: readonly number[];
  workStartHour: number;
  workEndHour: number;
  rooms: readonly RoomResponse[];
  roomById: ReadonlyMap<string, RoomResponse>;
  roomBookings: readonly CalendarRoomBooking[];
  events: readonly CalendarViewEvent[];
  viewerTimeZone: string;
  holidayByDate: ReadonlyMap<string, CompanyHoliday>;
  roomsNowLeftPct: number | null;
  currentHourFloat: number;
  selectedEventKey: string | null;
  onSelectEventKey: (key: string | null) => void;
  onOpenCreateModal: (prefill?: CreateEventPrefill) => void;
  onEditEvent: (ev: CalendarViewEvent) => void;
}

export const CalendarRoomsView: React.FC<CalendarRoomsViewProps> = ({
  selectedDate,
  todayIso,
  hours,
  workStartHour,
  workEndHour,
  rooms,
  roomById,
  roomBookings,
  events,
  viewerTimeZone,
  holidayByDate,
  roomsNowLeftPct,
  currentHourFloat,
  selectedEventKey,
  onSelectEventKey,
  onOpenCreateModal,
  onEditEvent,
}) => {
  const [capacityFilter, setCapacityFilter] = useState<CapacityFilter>('any');
  const [equipmentFilter, setEquipmentFilter] = useState<string>('all');
  const [galleryRoom, setGalleryRoom] = useState<RoomResponse | null>(null);

  const roomsHoliday = holidayByDate.get(selectedDate);

  const equipmentFilterOptions = useMemo(() => {
    const unique = Array.from(
      new Set(rooms.flatMap((r) => r.equipment).map((eq) => eq.trim()).filter(Boolean))
    ).sort((a, b) => a.localeCompare(b));
    return [
      { value: 'all', label: 'All' },
      ...unique.map((eq) => ({ value: eq, label: eq })),
    ];
  }, [rooms]);

  const filteredRooms = useMemo(() => {
    const capDef = CAPACITY_FILTER_OPTIONS.find((c) => c.value === capacityFilter);
    const minSeats = capDef?.minSeats ?? 0;

    return rooms.filter((room) => {
      if (room.capacity < minSeats) return false;
      if (equipmentFilter !== 'all') {
        const needle = equipmentFilter.toLowerCase();
        if (!room.equipment.some((eq) => eq.toLowerCase().includes(needle))) return false;
      }
      return true;
    });
  }, [rooms, capacityFilter, equipmentFilter]);

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-background">
      <div className="px-6 py-2.5 border-b border-border bg-card/60 flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1.5">
            <span className="text-xs font-medium text-muted-foreground mr-1">Capacity:</span>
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
            <span className="text-xs font-medium text-muted-foreground mr-1">Equipment:</span>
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
            <NumberFlow value={filteredRooms.length} /> of {rooms.length} rooms shown
            {' · '}click any free slot to book
          </span>
        </div>
      </div>

      {filteredRooms.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
          <Building2 className="h-8 w-8 text-muted-foreground/60 mb-2" />
          <p className="text-sm font-medium text-foreground">No meeting rooms match your filters</p>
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
          {/* --rooms-col is the room column width. The header and the rows share it, so they stay aligned. */}
          <div
            className="min-w-[920px] [--rooms-col:160px] sm:[--rooms-col:220px]"
            style={{ minWidth: `calc(var(--rooms-col) + ${hours.length * 92}px)` }}
          >
            <div
              className="sticky top-0 z-20 grid border-b border-border bg-card/95 backdrop-blur-xs"
              style={{
                gridTemplateColumns: `var(--rooms-col) repeat(${hours.length}, minmax(92px, 1fr))`,
              }}
            >
              <div className="sticky left-0 z-30 bg-card px-4 py-2.5 border-r border-border flex items-center justify-between">
                <span className="text-xs font-semibold text-foreground">Room</span>
                <span className="text-[11px] text-muted-foreground tabular-nums">
                  {formatShortDate(selectedDate)}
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

            <div>
              {filteredRooms.map((room, roomIdx) => {
                const bookingsForRoom = roomBookings
                  .filter((b) => b.roomId === room.id && b.date === selectedDate)
                  .sort((a, b) => a.startHour - b.startHour);
                const isTodayDuringWorkHours =
                  selectedDate === todayIso && roomsNowLeftPct !== null;
                const isRoomInUseNow =
                  isTodayDuringWorkHours &&
                  bookingsForRoom.some(
                    (b) =>
                      currentHourFloat >= b.startHour &&
                      currentHourFloat < b.startHour + b.durationHours
                  );

                return (
                  <div
                    key={room.id}
                    className="grid border-b border-border min-h-[84px]"
                    style={{ gridTemplateColumns: `var(--rooms-col) minmax(0, 1fr)` }}
                  >
                    <div className="sticky left-0 z-10 bg-card px-3 sm:px-4 py-3 border-r border-border flex flex-col justify-between gap-1.5">
                      <div className="min-w-0">
                        <div className="flex items-start justify-between gap-2">
                          <span
                            title={room.name}
                            className="text-sm font-semibold text-foreground line-clamp-2 break-words"
                          >
                            {room.name}
                          </span>
                          <span className="inline-flex shrink-0 items-center gap-1 rounded border border-border bg-muted/40 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums">
                            <Users className="h-3 w-3" />
                            {room.capacity}
                          </span>
                        </div>
                        <div className="mt-1.5 flex items-center gap-2">
                          <RoomCoverThumb room={room} size={40} />
                          <p className="min-w-0 flex-1 text-xs text-muted-foreground truncate">{room.floor}</p>
                          <RoomPhotosButton room={room} onOpen={() => setGalleryRoom(room)} />
                        </div>
                        {/* Its own line: beside the cover and the photos button, the 160 px phone
                            column left it about 44 px, so "Available now" wrapped and clipped. */}
                        {isTodayDuringWorkHours && (
                          <span
                            className={`mt-1 inline-flex items-center gap-1 whitespace-nowrap text-[11px] font-medium ${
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
                      <div className="hidden flex-wrap gap-1 sm:flex">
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
                            style={{ scrollMarginLeft: 'var(--rooms-col)' }}
                            onClick={() =>
                              onOpenCreateModal({
                                date: selectedDate,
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

                      {bookingsForRoom.map((booking) => {
                        const clamped = clampEventSlot(
                          booking.startHour,
                          booking.durationHours,
                          workStartHour,
                          workEndHour
                        );
                        const totalHours = Math.max(1, hours.length);
                        const leftPct =
                          ((clamped.startHour - workStartHour) / totalHours) * 100;
                        const widthPct = (clamped.durationHours / totalHours) * 100;
                        const timeLabel = `${formatHour(clamped.startHour)}–${formatHour(
                          clamped.startHour + clamped.durationHours
                        )}`;

                        if (booking.title === null || booking.eventId === null) {
                          return (
                            <div
                              key={`${booking.id}-${booking.startAt}`}
                              style={{
                                left: `calc(${leftPct}% + 4px)`,
                                width: `calc(${widthPct}% - 8px)`,
                              }}
                              className="absolute top-2 bottom-2 z-10 rounded-md border border-border bg-muted/75 text-muted-foreground pl-3 pr-2.5 py-1.5 text-left flex flex-col justify-between overflow-hidden"
                            >
                              <span className="absolute left-1 top-1.5 bottom-1.5 w-0.5 rounded-full bg-muted-foreground/45" />
                              <div className="flex items-center gap-1 min-w-0">
                                <Lock className="h-3 w-3 shrink-0 opacity-75" />
                                <span className="text-xs font-semibold truncate">
                                  Booked by {booking.bookedByDisplayName}
                                </span>
                              </div>
                              <div className="text-[11px] text-muted-foreground tabular-nums truncate">
                                {timeLabel}
                              </div>
                            </div>
                          );
                        }

                        const triggerKey = `room-${room.id}-${booking.id}-${booking.startAt}`;
                        const isOpen = selectedEventKey === triggerKey;
                        const existingEvent = events.find((e) => e.id === booking.eventId && e.startAt === booking.startAt);

                        return (
                          <Popover.Root
                            key={`${booking.id}-${booking.startAt}`}
                            open={isOpen}
                            onOpenChange={(open) => onSelectEventKey(open ? triggerKey : null)}
                          >
                            <Popover.Trigger
                              style={{
                                left: `calc(${leftPct}% + 4px)`,
                                width: `calc(${widthPct}% - 8px)`,
                              }}
                              className={`absolute top-2 bottom-2 z-10 rounded-[5px] pl-2.5 pr-2 py-1.5 text-left flex flex-col justify-between overflow-hidden transition-[transform,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.985] cursor-pointer ${COLOR_STYLES.amber}`}
                            >
                              <span
                                className="absolute inset-y-0 left-0 w-[3px] bg-[var(--ce-bar)]"
                              />
                              <div className="flex items-center gap-1 min-w-0">
                                <span className="text-xs font-semibold truncate">
                                  {booking.title}
                                </span>
                              </div>
                              <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground tabular-nums">
                                <span className="truncate">{timeLabel}</span>
                                <span className="truncate">{booking.bookedByDisplayName}</span>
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
                                  <RoomEventPopoverBody
                                    eventId={booking.eventId}
                                    existingEvent={existingEvent}
                                    viewerTimeZone={viewerTimeZone}
                                    roomById={roomById}
                                    onClose={() => onSelectEventKey(null)}
                                    onEdit={onEditEvent}
                                  />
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

      {galleryRoom && (
        <RoomMediaGallery
          room={galleryRoom}
          open
          onOpenChange={(open) => {
            if (!open) setGalleryRoom(null);
          }}
        />
      )}
    </div>
  );
};
