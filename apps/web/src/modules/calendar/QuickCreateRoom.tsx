import React, { useState } from 'react';
import { Building2, X } from 'lucide-react';
import type { RoomResponse } from '../../api/clients/calendar';
import { toneClass } from '../../lib/calendarTone';
import { PopoverRow } from './EventPopoverParts';

/** Whether the room bookings behind the free list are loaded; until then no room is called free. */
export type RoomsState = 'loading' | 'error' | 'ready';

/**
 * The room of a quick draft: "Add room" lists only the rooms free at the draft's time, and a chosen
 * room that a time change makes booked says so (the form then holds Save).
 */
export const QuickCreateRoom: React.FC<{
  rooms: readonly RoomResponse[];
  free: readonly RoomResponse[];
  state: RoomsState;
  roomId: string;
  /** Decided by the form, which also knows when a retry may book over its own lost save. */
  booked: boolean;
  onChange: (roomId: string) => void;
}> = ({ rooms, free, state, roomId, booked, onChange }) => {
  const [picking, setPicking] = useState(false);
  const room = rooms.find((r) => r.id === roomId);

  return (
    <PopoverRow icon={<Building2 />}>
      {room ? (
        <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="inline-flex h-6 items-center gap-1 rounded-full bg-muted pl-2.5 pr-1 text-xs">
            {room.name}
            <button
              type="button"
              onClick={() => onChange('')}
              className="-my-0.5 inline-flex h-5 w-5 items-center justify-center rounded-full text-muted-foreground hover:bg-border hover:text-foreground cursor-pointer"
            >
              <X className="h-3 w-3" />
              <span className="sr-only">Remove room</span>
            </button>
          </span>
          {booked && <span role="alert" className={`text-xs ${toneClass('red')} text-[var(--ce-text)]`}>Booked at this time</span>}
        </span>
      ) : picking ? (
        <div role="group" aria-label="Free rooms" className="-ml-1.5 rounded-[10px] p-1 ring-1 ring-border">
          {state !== 'ready' && (
            <p className="px-1.5 py-1 text-xs text-muted-foreground">
              {state === 'loading' ? 'Checking which rooms are free…' : 'Could not check the rooms. Try More options.'}
            </p>
          )}
          {state === 'ready' && free.length === 0 && <p className="px-1.5 py-1 text-xs text-muted-foreground">No room is free then</p>}
          {state === 'ready' &&
            free.map((r) => (
              <button
                key={r.id}
                type="button"
                onClick={() => onChange(r.id)}
                className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-[13px] transition-colors duration-150 hover:bg-muted cursor-pointer"
              >
                <span className="min-w-0 flex-1 truncate">{r.name}</span>
                <span className="shrink-0 text-xs text-muted-foreground">{`${r.floor} · ${r.capacity} seats`}</span>
              </button>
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
    </PopoverRow>
  );
};
