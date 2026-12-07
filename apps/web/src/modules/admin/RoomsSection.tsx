import React, { useState } from 'react';
import { Archive, ArchiveRestore, Pencil, Plus } from 'lucide-react';
import { toast } from 'sonner';
import type { RoomResponse } from '../../api/clients/calendar';
import { formatMutationError, isApiError } from '../../api/errors';
import { useArchiveRoom, useRooms } from '../../api/queries/useCalendar';
import { Button } from '../../components/ui/button';
import { Switch } from '../../components/ui/switch';
import { FIELD_ERROR_CLASS } from './adminFormStyles';
import { RoomsFormDialog } from './RoomsFormDialog';

const COLOR_DOT: Record<string, string> = {
  blue: 'bg-primary',
  emerald: 'bg-emerald-500',
  amber: 'bg-amber-500',
  sky: 'bg-sky-500',
};

interface RoomsSectionProps {
  canEdit: boolean;
}

export const RoomsSection: React.FC<RoomsSectionProps> = ({ canEdit }) => {
  const [showArchived, setShowArchived] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [editingRoom, setEditingRoom] = useState<RoomResponse | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const roomsQuery = useRooms({ includeArchived: showArchived });
  const archiveRoom = useArchiveRoom();

  const rooms = roomsQuery.data ?? [];

  const handleToggleArchive = async (room: RoomResponse, archived: boolean) => {
    if (!canEdit || archiveRoom.isPending) return;
    setActionError(null);
    try {
      await archiveRoom.mutateAsync({ id: room.id, archived });
      toast.success(archived ? 'Room archived' : 'Room unarchived');
    } catch (err) {
      if (isApiError(err, 'conflict') && !archived) {
        setActionError('A room with that name already exists.');
        return;
      }
      setActionError(formatMutationError(err));
    }
  };

  return (
    <section
      aria-labelledby="rooms-section-title"
      className="rounded-lg border border-border bg-card overflow-hidden shadow-2xs"
    >
      <div className="px-4 py-3 border-b border-border flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 id="rooms-section-title" className="text-sm font-semibold text-foreground">
            Meeting Rooms
          </h2>
          <p className="text-xs text-muted-foreground">
            Bookable rooms, seating capacity, equipment and approval requirements
          </p>
        </div>
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer">
            <Switch
              checked={showArchived}
              onCheckedChange={setShowArchived}
              aria-label="Show archived"
            />
            <span>Show archived</span>
          </label>
          {canEdit ? (
            <Button size="sm" onClick={() => setCreateOpen(true)}>
              <Plus className="h-3.5 w-3.5" />
              New Room
            </Button>
          ) : (
            <span className="shrink-0 rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs text-muted-foreground">
              Read only
            </span>
          )}
        </div>
      </div>

      {actionError && (
        <div className="px-4 pt-3">
          <p role="alert" className={FIELD_ERROR_CLASS}>{actionError}</p>
        </div>
      )}

      <div className="divide-y divide-border">
        {roomsQuery.isLoading ? (
          <p className="px-4 py-3 text-xs text-muted-foreground">Loading rooms...</p>
        ) : roomsQuery.isError ? (
          <p role="alert" className={`px-4 py-3 ${FIELD_ERROR_CLASS}`}>
            {formatMutationError(roomsQuery.error)}
          </p>
        ) : rooms.length === 0 ? (
          <p className="px-4 py-4 text-xs text-muted-foreground">
            No rooms yet.{canEdit ? ' Add one with New Room.' : ''}
          </p>
        ) : (
          rooms.map((room) => {
            const isArchived = room.archivedAt !== null;
            return (
              <div key={room.id} className="px-4 py-3 flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`h-2.5 w-2.5 rounded-full shrink-0 ${COLOR_DOT[room.color] ?? 'bg-primary'}`}
                      aria-hidden="true"
                    />
                    <span className="text-sm font-medium text-foreground">{room.name}</span>
                    {room.floor && (
                      <span className="text-xs text-muted-foreground">{room.floor}</span>
                    )}
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {room.capacity} {room.capacity === 1 ? 'seat' : 'seats'}
                    </span>
                    {room.isApprovalRequired && (
                      <span className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                        Approval required
                      </span>
                    )}
                    {isArchived && (
                      <span className="rounded-md border border-border bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                        Archived
                      </span>
                    )}
                  </div>

                  {room.equipment.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {room.equipment.map((item) => (
                        <span
                          key={item}
                          className="rounded-md border border-border bg-muted/40 px-2 py-0.5 text-[11px] text-muted-foreground"
                        >
                          {item}
                        </span>
                      ))}
                    </div>
                  )}

                  {room.notes && (
                    <p className="text-xs text-muted-foreground">{room.notes}</p>
                  )}
                </div>

                {canEdit && (
                  <div className="flex items-center gap-1 shrink-0">
                    {!isArchived && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-label={`Edit ${room.name}`}
                        onClick={() => setEditingRoom(room)}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                        Edit
                      </Button>
                    )}
                    {isArchived ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-label={`Unarchive ${room.name}`}
                        disabled={archiveRoom.isPending}
                        onClick={() => handleToggleArchive(room, false)}
                      >
                        <ArchiveRestore className="h-3.5 w-3.5" />
                        Unarchive
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-label={`Archive ${room.name}`}
                        disabled={archiveRoom.isPending}
                        onClick={() => handleToggleArchive(room, true)}
                      >
                        <Archive className="h-3.5 w-3.5" />
                        Archive
                      </Button>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {createOpen && <RoomsFormDialog room={null} onOpenChange={setCreateOpen} />}
      {editingRoom && (
        <RoomsFormDialog
          room={editingRoom}
          onOpenChange={(open) => {
            if (!open) setEditingRoom(null);
          }}
        />
      )}
    </section>
  );
};
