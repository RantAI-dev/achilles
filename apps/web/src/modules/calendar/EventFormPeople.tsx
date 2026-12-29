import React from 'react';
import { Users, Video } from 'lucide-react';
import type { RoomConflictResponse, RoomResponse } from '../../api/clients/calendar';
import { Switch } from '../../components/ui/switch';
import { toneClass } from '../../lib/calendarTone';
import type { CalendarLayer, UserProfile } from '../../types/achilles';
import { EventFormRoom } from './EventFormRoom';
import { PopoverRow } from './EventPopoverParts';
import { QuickCreateGuests } from './QuickCreateGuests';

interface EventFormPeopleProps {
  isGuest: boolean;
  isAllDay: boolean;
  layer: CalendarLayer;
  rooms: readonly RoomResponse[];
  roomId: string;
  onRoomChange: (roomId: string) => void;
  roomError?: string;
  roomConflicts: readonly RoomConflictResponse[];
  roomCheckFailed?: boolean;
  ianaTimeZone: string;
  showMeetingSwitch: boolean;
  addVideoRoom: boolean;
  onAddVideoRoomChange: (checked: boolean) => void;
  callerId: string;
  people: readonly UserProfile[];
  attendeeIds: readonly string[];
  onAttendeesChange: (ids: string[]) => void;
  attendeeWarnings: readonly string[];
  onSubmit: () => void;
  /** The stored attendees a guest keeps as they are; shown read-only, with nothing to change. */
  existingAttendees?: readonly { userId: string; displayName: string }[];
}

/** Guests found by name, the room, and the Achilles Meeting switch of the full event form. */
export const EventFormPeople: React.FC<EventFormPeopleProps> = (p) => {
  if (p.isGuest) {
    const shown = (p.existingAttendees ?? []).filter((a) => a.userId !== p.callerId);
    if (shown.length === 0) return null;
    return (
      <PopoverRow icon={<Users />}>
        <ul aria-label="Attendees" className="flex flex-wrap gap-1">
          {shown.map((a) => (
            <li key={a.userId} className="inline-flex h-6 items-center rounded-full bg-muted px-2.5 text-xs text-muted-foreground">
              {a.displayName}
            </li>
          ))}
        </ul>
      </PopoverRow>
    );
  }

  return (
    <>
      <QuickCreateGuests people={p.people} ids={p.attendeeIds} onChange={p.onAttendeesChange} onSubmit={p.onSubmit} />
      {p.attendeeWarnings.map((w, i) => (
        <p key={i} className={`ml-7 text-xs ${toneClass('yellow')} text-[var(--ce-text)]`}>{w}</p>
      ))}

      {!p.isAllDay && p.rooms.length > 0 && (
        <EventFormRoom
          rooms={p.rooms}
          roomId={p.roomId}
          onChange={p.onRoomChange}
          required={p.layer === 'rooms'}
          error={p.roomError}
          conflicts={p.roomConflicts}
          checkFailed={p.roomCheckFailed}
          timeZone={p.ianaTimeZone}
        />
      )}

      {p.showMeetingSwitch && (
        <PopoverRow icon={<Video />}>
          <label htmlFor="new-event-video-room" className="flex cursor-pointer items-center gap-2">
            Achilles Meeting
            <span className="text-xs text-muted-foreground">AI notes</span>
            <Switch
              id="new-event-video-room"
              checked={p.addVideoRoom}
              onCheckedChange={p.onAddVideoRoomChange}
              aria-label="Add Achilles Meeting"
              className="ml-auto"
            />
          </label>
        </PopoverRow>
      )}
    </>
  );
};
