import React, { useState } from 'react';
import { toast } from 'sonner';
import type { CreateRoomRequest, PatchRoomRequest, RoomResponse } from '../../api/clients/calendar';
import { formatMutationError, isApiError } from '../../api/errors';
import { useCreateRoom, usePatchRoom } from '../../api/queries/useCalendar';
import { mapFieldErrors } from '../../auth/authErrors';
import { Button } from '../../components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog';
import { Select, type SelectOption } from '../../components/ui/select';
import { Switch } from '../../components/ui/switch';
import { DIALOG_CLASS, FIELD_ERROR_CLASS, INPUT_CLASS, LABEL_CLASS } from './adminFormStyles';
import { RoomMediaEditor } from './RoomMediaEditor';

const ROOM_COLOR_OPTIONS: SelectOption<string>[] = [
  { value: 'blue', label: 'Blue' },
  { value: 'emerald', label: 'Emerald' },
  { value: 'amber', label: 'Amber' },
  { value: 'sky', label: 'Sky' },
];

const ROOM_FIELDS = [
  '/name',
  '/capacity',
  '/floor',
  '/color',
  '/equipment',
  '/isApprovalRequired',
  '/notes',
] as const;

type RoomField = (typeof ROOM_FIELDS)[number];
const DUPLICATE_ROOM_TEXT = 'A room with that name already exists.';
// The server also answers `conflict` when someone archived the room while this form was open.
const ARCHIVED_ROOM_TEXT = 'This room was archived. Unarchive it before editing.';

function parseEquipment(raw: string): string[] {
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function sameEquipment(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, i) => item === b[i]);
}

interface RoomsFormDialogProps {
  room: RoomResponse | null;
  onOpenChange: (open: boolean) => void;
}

export const RoomsFormDialog: React.FC<RoomsFormDialogProps> = ({ room, onOpenChange }) => {
  const createRoom = useCreateRoom();
  const patchRoom = usePatchRoom();
  const busy = createRoom.isPending || patchRoom.isPending;

  const [name, setName] = useState(room?.name ?? '');
  const [capacityText, setCapacityText] = useState(room ? String(room.capacity) : '');
  const [floor, setFloor] = useState(room?.floor ?? '');
  const [color, setColor] = useState(room?.color ?? 'blue');
  const [equipmentText, setEquipmentText] = useState(room ? room.equipment.join(', ') : '');
  const [isApprovalRequired, setIsApprovalRequired] = useState(room?.isApprovalRequired ?? false);
  const [notes, setNotes] = useState(room?.notes ?? '');
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<RoomField, string>>>({});
  const [formError, setFormError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;

    const localErrors: Partial<Record<RoomField, string>> = {};
    const trimmedName = name.trim();
    if (!trimmedName) localErrors['/name'] = 'Room name is required.';

    const parsedCapacity = Number(capacityText);
    if (!capacityText.trim() || !Number.isInteger(parsedCapacity) || parsedCapacity < 1) {
      localErrors['/capacity'] = 'Capacity must be a positive whole number.';
    }

    if (Object.keys(localErrors).length > 0) {
      setFieldErrors(localErrors);
      return;
    }

    setFieldErrors({});
    setFormError(null);
    const trimmedFloor = floor.trim();
    const parsedEquipment = parseEquipment(equipmentText);
    const trimmedNotes = notes.trim();

    try {
      if (room) {
        const body: PatchRoomRequest = {};
        if (trimmedName !== room.name) body.name = trimmedName;
        if (parsedCapacity !== room.capacity) body.capacity = parsedCapacity;
        if (trimmedFloor !== room.floor) body.floor = trimmedFloor;
        if (color !== room.color) body.color = color;
        if (!sameEquipment(parsedEquipment, room.equipment)) body.equipment = parsedEquipment;
        if (isApprovalRequired !== room.isApprovalRequired) body.isApprovalRequired = isApprovalRequired;
        if (trimmedNotes !== room.notes) body.notes = trimmedNotes;

        if (Object.keys(body).length > 0) {
          await patchRoom.mutateAsync({ id: room.id, body });
          toast.success('Room updated');
        }
      } else {
        const body: CreateRoomRequest = {
          name: trimmedName,
          capacity: parsedCapacity,
        };
        if (trimmedFloor) body.floor = trimmedFloor;
        if (parsedEquipment.length > 0) body.equipment = parsedEquipment;
        if (color !== 'blue') body.color = color;
        if (isApprovalRequired) body.isApprovalRequired = true;
        if (trimmedNotes) body.notes = trimmedNotes;

        await createRoom.mutateAsync(body);
        toast.success('Room created');
      }
      onOpenChange(false);
    } catch (err) {
      if (isApiError(err, 'conflict')) {
        setFormError(room && name.trim() === room.name ? ARCHIVED_ROOM_TEXT : DUPLICATE_ROOM_TEXT);
        return;
      }
      if (isApiError(err, 'invalid_request') && err.fieldErrors.length > 0) {
        const mapped = mapFieldErrors(err, ROOM_FIELDS);
        if (Object.keys(mapped).length > 0) {
          setFieldErrors(mapped);
          return;
        }
      }
      setFormError(formatMutationError(err));
    }
  };

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className={DIALOG_CLASS} showCloseButton={false}>
        <form onSubmit={handleSubmit} className="flex flex-col min-h-0 flex-1 overflow-hidden">
          <div className="px-5 py-4 border-b border-border flex items-start justify-between gap-3 shrink-0">
            <div className="min-w-0">
              <DialogTitle>{room ? `Edit ${room.name}` : 'New Room'}</DialogTitle>
              <DialogDescription className="mt-0.5">
                Configure room capacity, location, equipment and booking rules.
              </DialogDescription>
            </div>
            <DialogClose />
          </div>

          <div className="p-5 space-y-4 flex-1 min-h-0 overflow-y-auto">
            <div className="space-y-1.5">
              <label htmlFor="room-name" className={LABEL_CLASS}>
                Name
              </label>
              <input
                id="room-name"
                type="text"
                autoFocus
                value={name}
                aria-invalid={Boolean(fieldErrors['/name'])}
                onChange={(e) => {
                  setName(e.target.value);
                  setFieldErrors((prev) => ({ ...prev, '/name': undefined }));
                  setFormError(null);
                }}
                placeholder="e.g., Room A · Boardroom"
                className={INPUT_CLASS}
              />
              {fieldErrors['/name'] && <p role="alert" className={FIELD_ERROR_CLASS}>{fieldErrors['/name']}</p>}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label htmlFor="room-capacity" className={LABEL_CLASS}>
                  Capacity
                </label>
                <input
                  id="room-capacity"
                  type="number"
                  min={1}
                  max={1000}
                  value={capacityText}
                  aria-invalid={Boolean(fieldErrors['/capacity'])}
                  onChange={(e) => {
                    setCapacityText(e.target.value);
                    setFieldErrors((prev) => ({ ...prev, '/capacity': undefined }));
                  }}
                  placeholder="e.g., 12"
                  className={INPUT_CLASS}
                />
                {fieldErrors['/capacity'] && (
                  <p role="alert" className={FIELD_ERROR_CLASS}>{fieldErrors['/capacity']}</p>
                )}
              </div>

              <div className="space-y-1.5">
                <label htmlFor="room-floor" className={LABEL_CLASS}>
                  Floor
                </label>
                <input
                  id="room-floor"
                  type="text"
                  value={floor}
                  aria-invalid={Boolean(fieldErrors['/floor'])}
                  onChange={(e) => {
                    setFloor(e.target.value);
                    setFieldErrors((prev) => ({ ...prev, '/floor': undefined }));
                  }}
                  placeholder="e.g., Floor 2"
                  className={INPUT_CLASS}
                />
                {fieldErrors['/floor'] && <p role="alert" className={FIELD_ERROR_CLASS}>{fieldErrors['/floor']}</p>}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 items-start">
              <div className="space-y-1.5">
                <span className={LABEL_CLASS}>Color</span>
                <Select
                  value={color}
                  onValueChange={(v) => {
                    setColor(v);
                    setFieldErrors((prev) => ({ ...prev, '/color': undefined }));
                  }}
                  options={ROOM_COLOR_OPTIONS}
                  aria-label="Color"
                  className="w-full"
                />
                {fieldErrors['/color'] && <p role="alert" className={FIELD_ERROR_CLASS}>{fieldErrors['/color']}</p>}
              </div>

              <div className="space-y-1.5 pt-6">
                <label className="flex items-center gap-2 text-xs font-medium text-foreground cursor-pointer">
                  <Switch
                    checked={isApprovalRequired}
                    onCheckedChange={setIsApprovalRequired}
                    aria-label="Require approval"
                  />
                  <span>Require approval</span>
                </label>
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="room-equipment" className={LABEL_CLASS}>
                Equipment
              </label>
              <input
                id="room-equipment"
                type="text"
                value={equipmentText}
                aria-invalid={Boolean(fieldErrors['/equipment'])}
                onChange={(e) => {
                  setEquipmentText(e.target.value);
                  setFieldErrors((prev) => ({ ...prev, '/equipment': undefined }));
                }}
                placeholder="e.g., 4K Display, Whiteboard"
                className={INPUT_CLASS}
              />
              {fieldErrors['/equipment'] && (
                <p role="alert" className={FIELD_ERROR_CLASS}>{fieldErrors['/equipment']}</p>
              )}
              <p className="text-[11px] text-muted-foreground">Comma-separated list of equipment.</p>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="room-notes" className={LABEL_CLASS}>
                Notes
              </label>
              <textarea
                id="room-notes"
                rows={2}
                value={notes}
                aria-invalid={Boolean(fieldErrors['/notes'])}
                onChange={(e) => {
                  setNotes(e.target.value);
                  setFieldErrors((prev) => ({ ...prev, '/notes': undefined }));
                }}
                placeholder="Optional access or setup notes"
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
              />
              {fieldErrors['/notes'] && <p role="alert" className={FIELD_ERROR_CLASS}>{fieldErrors['/notes']}</p>}
            </div>

            <div className="border-t border-border pt-4">
              {room ? (
                <RoomMediaEditor room={room} />
              ) : (
                <p className="text-xs text-muted-foreground">Add photos and videos after you create the room.</p>
              )}
            </div>

            {formError && <p role="alert" className={FIELD_ERROR_CLASS}>{formError}</p>}
          </div>

          <div className="px-5 py-3 border-t border-border flex items-center justify-end gap-2 shrink-0">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={busy}>
              {busy ? 'Saving...' : room ? 'Save Room' : 'Create Room'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
