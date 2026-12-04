import React, { useMemo, useState } from 'react';
import { toast } from 'sonner';
import type { AdminUserResponse } from '../../api/clients/adminUsers';
import type { UserGroupResponse } from '../../api/clients/userGroups';
import { formatMutationError, isApiError } from '../../api/errors';
import {
  useAddUserGroupMember,
  useRemoveUserGroupMember,
  useUserGroupMembers,
} from '../../api/queries/useUserGroups';
import { Button } from '../../components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog';
import { Select, type SelectOption } from '../../components/ui/select';
import { DIALOG_CLASS, FIELD_ERROR_CLASS, LABEL_CLASS } from './adminFormStyles';

interface UserGroupMembersDialogProps {
  group: UserGroupResponse;
  /** Eligible members (not guest, not deactivated), from the admin users list. */
  eligible: readonly AdminUserResponse[];
  onOpenChange: (open: boolean) => void;
}

/** Lists the active members a group resolves to, and adds or removes members. */
export const UserGroupMembersDialog: React.FC<UserGroupMembersDialogProps> = ({ group, eligible, onOpenChange }) => {
  const membersQuery = useUserGroupMembers(group.id);
  const addMutation = useAddUserGroupMember();
  const removeMutation = useRemoveUserGroupMember();
  const [addId, setAddId] = useState('');
  const [error, setError] = useState<string | null>(null);

  const current = membersQuery.data ?? [];
  const currentIds = useMemo(() => new Set(current.map((m) => m.id)), [current]);
  const addOptions = useMemo<SelectOption[]>(
    () => [
      { value: '', label: 'Choose a member' },
      ...eligible.filter((m) => !currentIds.has(m.id)).map((m) => ({ value: m.id, label: m.displayName })),
    ],
    [eligible, currentIds]
  );

  const handleAdd = async () => {
    if (!addId) return;
    setError(null);
    try {
      await addMutation.mutateAsync({ groupId: group.id, userId: addId });
      toast.success('Member added');
      setAddId('');
    } catch (err) {
      setError(
        isApiError(err, 'conflict') ? 'That member is already in this group.' : formatMutationError(err)
      );
    }
  };

  const handleRemove = async (userId: string, displayName: string) => {
    setError(null);
    try {
      await removeMutation.mutateAsync({ groupId: group.id, userId });
      toast.success(`${displayName} removed from @${group.handle}`);
    } catch (err) {
      setError(formatMutationError(err));
    }
  };

  const busy = addMutation.isPending || removeMutation.isPending;

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className={DIALOG_CLASS} showCloseButton={false}>
        <div className="px-5 py-4 border-b border-border flex items-start justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <DialogTitle>Members of @{group.handle}</DialogTitle>
            <DialogDescription className="mt-0.5">
              Invited members count toward the group total but are not listed here until they accept.
            </DialogDescription>
          </div>
          <DialogClose />
        </div>

        <div className="p-5 space-y-4 flex-1 min-h-0 overflow-y-auto">
          <div className="space-y-1.5">
            <span className={LABEL_CLASS}>Add a member</span>
            <div className="flex items-center gap-2">
              <div className="flex-1 min-w-0">
                <Select value={addId} onValueChange={setAddId} options={addOptions} aria-label="Member to add" className="w-full" />
              </div>
              <Button type="button" variant="outline" size="sm" disabled={!addId || busy} onClick={handleAdd}>
                Add
              </Button>
            </div>
          </div>

          <div className="rounded-md border border-border divide-y divide-border">
            {membersQuery.isPending && <p className="px-3 py-2 text-xs text-muted-foreground">Loading members...</p>}
            {membersQuery.isSuccess && current.length === 0 && (
              <p className="px-3 py-2 text-xs text-muted-foreground">No active members yet.</p>
            )}
            {current.map((m) => (
              <div key={m.id} className="flex items-center gap-3 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-foreground truncate">{m.displayName}</div>
                  <div className="text-[11px] text-muted-foreground truncate">{m.email}</div>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  aria-label={`Remove ${m.displayName} from @${group.handle}`}
                  onClick={() => handleRemove(m.id, m.displayName)}
                >
                  Remove
                </Button>
              </div>
            ))}
          </div>

          {error && (
            <p role="alert" className={FIELD_ERROR_CLASS}>
              {error}
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
};
