import React, { useState } from 'react';
import { Building2, Check, Video } from 'lucide-react';
import type { RoomConflictResponse, RoomResponse } from '../../api/clients/calendar';
import { RoomCoverThumb } from '../../components/rooms/RoomCoverThumb';
import { RoomMediaGallery } from '../../components/rooms/RoomMediaGallery';
import { RoomPhotosButton } from '../../components/rooms/RoomPhotosButton';
import { Switch } from '../../components/ui/switch';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { formatHour, formatShortDate } from '../../lib/schedule';
import type { CalendarLayer, UserProfile } from '../../types/achilles';
import { formatRoomConflictLine } from './roomConflictLines';

interface EventFormRoomAndAttendeesProps {
  isGuest: boolean;
  isAllDay: boolean;
  layer: CalendarLayer;
  rooms: readonly RoomResponse[];
  roomId: string;
  onRoomChange: (roomId: string) => void;
  roomError?: string;
  roomConflicts: readonly RoomConflictResponse[];
  roomCheckFailed?: boolean;
  eventDate: string;
  slotStartHour: number;
  slotDurationHours: number;
  ianaTimeZone: string;
  showMeetingSwitch: boolean;
  addVideoRoom: boolean;
  onAddVideoRoomChange: (checked: boolean) => void;
  currentUser: UserProfile;
  permittedAttendees: readonly UserProfile[];
  attendeeIds: readonly string[];
  onToggleAttendee: (uid: string) => void;
  attendeeWarnings: readonly string[];
  /** The stored attendees a guest keeps as they are; shown read-only, with nothing to toggle. */
  existingAttendees?: readonly { userId: string; displayName: string }[];
}

export const EventFormRoomAndAttendees: React.FC<EventFormRoomAndAttendeesProps> = ({
  isGuest,
  isAllDay,
  layer,
  rooms,
  roomId,
  onRoomChange,
  roomError,
  roomConflicts,
  roomCheckFailed,
  eventDate,
  slotStartHour,
  slotDurationHours,
  ianaTimeZone,
  showMeetingSwitch,
  addVideoRoom,
  onAddVideoRoomChange,
  currentUser,
  permittedAttendees,
  attendeeIds,
  onToggleAttendee,
  attendeeWarnings,
  existingAttendees,
}) => {
  const [galleryRoom, setGalleryRoom] = useState<RoomResponse | null>(null);

  if (isGuest) {
    const visibleAttendees = (existingAttendees ?? []).filter((a) => a.userId !== currentUser.id);
    if (visibleAttendees.length === 0) return null;
    return (
      <div className="space-y-2">
        <span className="text-xs font-medium text-foreground tabular-nums block">
          Attendees ({visibleAttendees.length})
        </span>
        <ul aria-label="Attendees" className="flex flex-wrap gap-1.5">
          {visibleAttendees.map((a) => (
            <li key={a.userId}>
              <span className="inline-flex items-center rounded-full border border-border bg-background px-2.5 py-1 text-xs text-muted-foreground">
                {a.displayName}
              </span>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  return (
    <>
      {!isAllDay && rooms.length > 0 && (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground flex items-center gap-1.5">
              <Building2 className="h-3.5 w-3.5 text-muted-foreground" />
              Meeting Room Booking
            </span>
            <span className="text-[11px] text-muted-foreground tabular-nums">
              {formatShortDate(eventDate)} · {formatHour(slotStartHour)}–
              {formatHour(slotStartHour + slotDurationHours)}
            </span>
          </div>

          <div className="grid grid-cols-1 gap-1.5">
            {layer !== 'rooms' && (
              <button
                type="button"
                onClick={() => onRoomChange('')}
                className={`flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-left text-xs cursor-pointer ${
                  roomId === ''
                    ? 'border-primary bg-primary/[0.06] text-foreground font-medium'
                    : 'border-border bg-background text-muted-foreground hover:text-foreground hover:bg-muted/40'
                }`}
              >
                <span>None (No physical room)</span>
                {roomId === '' && <Check className="h-3.5 w-3.5 text-primary shrink-0" />}
              </button>
            )}

            {rooms.map((room) => {
              const isSelected = roomId === room.id;
              return (
                <div key={room.id} className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onRoomChange(room.id)}
                    className={`flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md border px-3 py-2 text-left cursor-pointer ${
                      isSelected
                        ? 'border-primary bg-primary/[0.06] text-foreground'
                        : 'border-border bg-background text-foreground hover:border-primary/40 hover:bg-muted/30'
                    }`}
                  >
                    <span className="min-w-0 flex items-center gap-2.5">
                      <RoomCoverThumb room={room} size={40} />
                      <span className="min-w-0 flex flex-col">
                        <span className="text-xs font-semibold line-clamp-2 break-words">{room.name}</span>
                        <span className="text-[11px] text-muted-foreground tabular-nums">
                          {room.floor} · {room.capacity} seats
                        </span>
                      </span>
                    </span>
                    {isSelected && <Check className="h-3.5 w-3.5 text-primary shrink-0" />}
                  </button>
                  <RoomPhotosButton room={room} onOpen={() => setGalleryRoom(room)} />
                </div>
              );
            })}
          </div>

          {roomError && <p className="text-xs text-rose-600 dark:text-rose-400">{roomError}</p>}

          {roomCheckFailed && roomConflicts.length === 0 && (
            <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
              Could not check room availability.
            </div>
          )}

          {roomConflicts.length > 0 && (
            <div className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300 space-y-1">
              <p className="font-medium">Room conflicts:</p>
              {roomConflicts.map((c, idx) => (
                <p key={`${c.bookedById}-${c.startAt}-${idx}`} className="tabular-nums">
                  {formatRoomConflictLine(c, ianaTimeZone)}
                </p>
              ))}
            </div>
          )}
        </div>
      )}

      {showMeetingSwitch && (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/35 px-3.5 py-2.5">
          <label
            htmlFor="new-event-video-room"
            className="flex items-center gap-2.5 min-w-0 cursor-pointer"
          >
            <div className="h-7 w-7 rounded-md border border-primary/25 bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <Video className="h-3.5 w-3.5" />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-medium text-foreground">Add Achilles Meeting</p>
              <p className="text-[11px] text-muted-foreground truncate">
                Creates a synced upcoming room with AI notes
              </p>
            </div>
          </label>
          <Switch
            id="new-event-video-room"
            checked={addVideoRoom}
            onCheckedChange={onAddVideoRoomChange}
            aria-label="Add Achilles Meeting"
          />
        </div>
      )}

      <div className="space-y-2">
        <span className="text-xs font-medium text-foreground tabular-nums block">
          Attendees ({1 + attendeeIds.length})
        </span>
        <div className="flex flex-wrap gap-1.5">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/35 bg-primary/10 px-2.5 py-1 text-xs font-medium text-foreground">
            <UserAvatar user={currentUser} size="xs" />
            <span>{currentUser.name.split(' ')[0]} (You)</span>
          </span>

          {permittedAttendees.map((u) => {
            const selected = attendeeIds.includes(u.id);
            return (
              <button
                key={u.id}
                type="button"
                onClick={() => onToggleAttendee(u.id)}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium cursor-pointer ${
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

        {attendeeWarnings.length > 0 && (
          <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300 space-y-0.5">
            {attendeeWarnings.map((w, i) => (
              <p key={i}>{w}</p>
            ))}
          </div>
        )}
      </div>

      {galleryRoom && (
        <RoomMediaGallery
          room={galleryRoom}
          open
          onOpenChange={(open) => {
            if (!open) setGalleryRoom(null);
          }}
        />
      )}
    </>
  );
};
