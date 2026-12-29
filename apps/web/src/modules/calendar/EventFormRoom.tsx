import React, { useState } from 'react';
import { Building2, X } from 'lucide-react';
import type { RoomConflictResponse, RoomResponse } from '../../api/clients/calendar';
import { RoomCoverThumb } from '../../components/rooms/RoomCoverThumb';
import { RoomMediaGallery } from '../../components/rooms/RoomMediaGallery';
import { RoomPhotosButton } from '../../components/rooms/RoomPhotosButton';
import { toneClass } from '../../lib/calendarTone';
import { PopoverRow } from './EventPopoverParts';
import { formatRoomConflictLine } from './roomConflictLines';

const RED = `text-xs ${toneClass('red')} text-[var(--ce-text)]`;

/**
 * The room of the full form: one line for the chosen room, or "Add room" that lists them all. A
 * Meeting Rooms event must keep a room, so there it can be changed but not removed.
 */
export const EventFormRoom: React.FC<{
  rooms: readonly RoomResponse[];
  roomId: string;
  onChange: (roomId: string) => void;
  required: boolean;
  error?: string;
  conflicts: readonly RoomConflictResponse[];
  checkFailed?: boolean;
  timeZone: string;
}> = ({ rooms, roomId, onChange, required, error, conflicts, checkFailed, timeZone }) => {
  const [picking, setPicking] = useState(false);
  const [gallery, setGallery] = useState<RoomResponse | null>(null);
  const room = rooms.find((r) => r.id === roomId);
  const choose = (id: string) => {
    onChange(id);
    setPicking(false);
  };

  return (
    <PopoverRow icon={<Building2 />}>
      {room && !picking ? (
        <div className="-my-1 flex items-center gap-1">
          <button
            type="button"
            onClick={() => setPicking(true)}
            aria-label={`Room: ${room.name}`}
            className="-ml-1.5 flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left transition-colors duration-150 hover:bg-hover cursor-pointer"
          >
            <RoomCoverThumb room={room} size={24} />
            <span className="truncate">{room.name}</span>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{`${room.floor} · ${room.capacity} seats`}</span>
          </button>
          <RoomPhotosButton room={room} onOpen={() => setGallery(room)} className="h-7 w-7 border-0 bg-transparent hover:bg-muted" />
          {!required && (
            <button
              type="button"
              onClick={() => onChange('')}
              className="ml-auto inline-flex h-6 w-6 items-center justify-center rounded-full text-muted-foreground transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
              <span className="sr-only">Remove room</span>
            </button>
          )}
        </div>
      ) : picking || required ? (
        <div role="group" aria-label="Rooms" className="-ml-1.5 rounded-[10px] p-1 ring-1 ring-border">
          {rooms.map((r) => (
            <div key={r.id} className="flex items-center gap-1">
              <button
                type="button"
                aria-pressed={r.id === roomId}
                onClick={() => choose(r.id)}
                className={`flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1 text-left transition-colors duration-150 hover:bg-muted cursor-pointer ${r.id === roomId ? 'bg-muted' : ''}`}
              >
                <RoomCoverThumb room={r} size={24} />
                <span className="min-w-0 flex-1 truncate">{r.name}</span>
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{`${r.floor} · ${r.capacity} seats`}</span>
              </button>
              <RoomPhotosButton room={r} onOpen={() => setGallery(r)} className="h-7 w-7 border-0 bg-transparent hover:bg-muted" />
            </div>
          ))}
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setPicking(true)}
          className="-mx-1.5 rounded-md px-1.5 text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground cursor-pointer"
        >
          Add room
        </button>
      )}
      {error && <p className={RED}>{error}</p>}
      {checkFailed && conflicts.length === 0 && <p className={`text-xs ${toneClass('yellow')} text-[var(--ce-text)]`}>Could not check room availability.</p>}
      {conflicts.length > 0 && (
        <div className={`${RED} tabular-nums`}>
          <p className="font-medium">Room conflicts:</p>
          {conflicts.map((c, idx) => (
            <p key={`${c.bookedById}-${c.startAt}-${idx}`}>{formatRoomConflictLine(c, timeZone)}</p>
          ))}
        </div>
      )}
      {gallery && <RoomMediaGallery room={gallery} open onOpenChange={(open) => !open && setGallery(null)} />}
    </PopoverRow>
  );
};
