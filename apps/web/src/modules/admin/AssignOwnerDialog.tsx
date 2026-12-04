import React, { useMemo, useState } from 'react';
import type { AdminUserResponse } from '../../api/clients/adminUsers';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';

interface AssignOwnerDialogProps {
  open: boolean;
  groupName: string;
  /** Every org member; the dialog offers the active, non-guest ones, the caller first. */
  users: readonly AdminUserResponse[];
  currentUserId: string;
  pending?: boolean;
  onConfirm: (userId: string) => void;
  onOpenChange: (open: boolean) => void;
}

/** The eligible members of the org, the caller first. Guests and deactivated accounts are never offered. */
export function eligibleOwnerChoices(
  users: readonly AdminUserResponse[],
  currentUserId: string
): AdminUserResponse[] {
  return users
    .filter((u) => u.status === 'active' && u.role !== 'guest')
    .sort((a, b) => {
      if (a.id === currentUserId) return -1;
      if (b.id === currentUserId) return 1;
      return a.displayName.localeCompare(b.displayName, undefined, { sensitivity: 'base' });
    });
}

/** Picks the new owner of a group that has none who can run it. The caller is preselected. */
export const AssignOwnerDialog: React.FC<AssignOwnerDialogProps> = ({
  open,
  groupName,
  users,
  currentUserId,
  pending = false,
  onConfirm,
  onOpenChange,
}) => {
  const choices = useMemo(() => eligibleOwnerChoices(users, currentUserId), [users, currentUserId]);
  const [picked, setPicked] = useState<string | null>(null);
  const selected = picked ?? choices[0]?.id ?? '';

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent
        title={`Assign an owner to ${groupName}`}
        description="The owner can run the group again: unarchive it, manage members and archive it. Pick an active member of the organization."
        className="max-w-sm p-0 overflow-hidden"
      >
        <div className="px-5 py-4 space-y-2">
          <label htmlFor="assign-owner-user" className="text-xs font-medium text-foreground block">
            New owner
          </label>
          <select
            id="assign-owner-user"
            className="w-full h-9 rounded-md border border-border bg-background px-2.5 text-sm"
            value={selected}
            disabled={pending || choices.length === 0}
            onChange={(e) => setPicked(e.target.value)}
          >
            {choices.map((u) => (
              <option key={u.id} value={u.id}>
                {u.id === currentUserId ? 'Assign to me' : u.displayName}
              </option>
            ))}
          </select>
          {choices.length === 0 && (
            <p className="text-xs text-muted-foreground">No active member can own this group.</p>
          )}
        </div>
        <div className="px-5 py-3.5 bg-muted/40 flex items-center justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={pending || selected === ''}
            onClick={() => onConfirm(selected)}
          >
            Assign owner
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
};
