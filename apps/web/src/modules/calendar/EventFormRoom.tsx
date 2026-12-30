import React, { useEffect, useRef, useState } from 'react';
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
 * Meeting Rooms event must keep a room, so there it can be changed but not removed. Escape or
 * Cancel closes only the list, and the keyboard follows the list open and closed.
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
  const list = useRef<HTMLDivElement>(null);
  // The row button or Add room, whichever shows: the keyboard comes back here.
  const anchor = useRef<HTMLButtonElement>(null);
  // Where the keyboard goes after the next render: into the list, or back to the row or Add room.
  const focusNext = useRef<'list' | 'row' | null>(null);
  const room = rooms.find((r) => r.id === roomId);
  const open = () => {
    focusNext.current = 'list';
    setPicking(true);
  };
  const close = () => {
    focusNext.current = 'row';
    setPicking(false);
  };
  const choose = (id: string) => {
    onChange(id);
    close();
  };
  const remove = () => {
    focusNext.current = 'row';
    onChange('');
  };
  useEffect(() => {
    const target = focusNext.current;
    focusNext.current = null;
    // A selector list returns the first match in the document, so ask for the chosen room first.
    if (target === 'list') (list.current?.querySelector<HTMLElement>('[aria-pressed="true"]') ?? list.current?.querySelector<HTMLElement>('button'))?.focus();
    if (target === 'row') anchor.current?.focus();
  });

  return (
    <PopoverRow icon={<Building2 />}>
      {roomId && !room && !picking ? (
        // An archived room is no longer listed, but the event still holds it until it is removed.
        <div className="-my-1 flex items-center gap-1">
          <button type="button" ref={anchor} onClick={open} className="-ml-1.5 rounded-md px-1.5 py-1 text-muted-foreground transition-colors duration-150 hover:bg-hover cursor-pointer">
            Room no longer available
          </button>
          {!required && <RemoveRoom onRemove={remove} />}
        </div>
      ) : room && !picking ? (
        <div className="-my-1 flex items-center gap-1">
          <button
            type="button"
            ref={anchor}
            onClick={open}
            aria-label={`Room: ${room.name}`}
            className="-ml-1.5 flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left transition-colors duration-150 hover:bg-hover cursor-pointer"
          >
            <RoomCoverThumb room={room} size={24} />
            <span className="truncate">{room.name}</span>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{`${room.floor} · ${room.capacity} seats`}</span>
          </button>
          <RoomPhotosButton room={room} onOpen={() => setGallery(room)} className="h-7 w-7 border-0 bg-transparent hover:bg-muted" />
          {!required && <RemoveRoom onRemove={remove} />}
        </div>
      ) : picking || required ? (
        <div
          ref={list}
          role="group"
          aria-label="Rooms"
          onKeyDown={(e) => {
            // Escape closes the list, not the form and everything typed in it.
            if (e.key !== 'Escape' || !picking) return;
            e.preventDefault();
            e.stopPropagation();
            close();
          }}
          className="-ml-1.5 rounded-[10px] p-1 ring-1 ring-border"
        >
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
          {picking && (
            <button type="button" onClick={close} className="mt-0.5 w-full rounded-md px-1.5 py-1 text-left text-xs text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground cursor-pointer">
              Cancel
            </button>
          )}
        </div>
      ) : (
        <button
          type="button"
          ref={anchor}
          onClick={open}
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

const RemoveRoom: React.FC<{ onRemove: () => void }> = ({ onRemove }) => (
  <button
    type="button"
    onClick={onRemove}
    className="ml-auto inline-flex h-6 w-6 items-center justify-center rounded-full text-muted-foreground transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer"
  >
    <X className="h-3.5 w-3.5" />
    <span className="sr-only">Remove room</span>
  </button>
);
