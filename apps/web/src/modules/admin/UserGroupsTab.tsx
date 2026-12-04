import { useMemo, useState } from 'react';
import { Pencil, Plus, Trash2, Users } from 'lucide-react';
import { toast } from 'sonner';
import type { UserGroupResponse } from '../../api/clients/userGroups';
import { useAdminUsers } from '../../api/queries/useAdminUsers';
import { useDeleteUserGroup, useUserGroups } from '../../api/queries/useUserGroups';
import { formatMutationError } from '../../api/errors';
import { Button } from '../../components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog';
import { DIALOG_CLASS, FIELD_ERROR_CLASS } from './adminFormStyles';
import { eligibleMembers } from './memberChoices';
import { UserGroupFormDialog } from './UserGroupFormDialog';
import { UserGroupMembersDialog } from './UserGroupMembersDialog';

type GroupDialog =
  | { kind: 'create' }
  | { kind: 'edit'; group: UserGroupResponse }
  | { kind: 'members'; group: UserGroupResponse }
  | { kind: 'delete'; group: UserGroupResponse };

export function UserGroupsTab() {
  const groupsQuery = useUserGroups();
  const usersQuery = useAdminUsers();
  const [dialog, setDialog] = useState<GroupDialog | null>(null);
  const groups = groupsQuery.data ?? [];
  const members = useMemo(() => eligibleMembers(usersQuery.data ?? []), [usersQuery.data]);

  const close = (open: boolean) => {
    if (!open) setDialog(null);
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">
          Groups are named sets of members for @mentions and bulk access. A group and a team can share a name.
        </p>
        <Button type="button" variant="default" size="sm" onClick={() => setDialog({ kind: 'create' })}>
          <Plus className="h-4 w-4" />
          <span>New group</span>
        </Button>
      </div>

      {(groupsQuery.isError || usersQuery.isError) && (
        <div
          role="alert"
          className="rounded-lg border border-destructive/35 bg-destructive/[0.06] px-4 py-3 flex items-center justify-between gap-3"
        >
          <span className="text-xs text-destructive font-medium">
            {formatMutationError(groupsQuery.error ?? usersQuery.error)}
          </span>
          <Button type="button" variant="outline" size="sm" onClick={() => void groupsQuery.refetch()}>
            Retry
          </Button>
        </div>
      )}

      <div className="rounded-lg border border-border bg-card overflow-hidden shadow-2xs">
        <div className="px-4 py-3 border-b border-border flex items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-foreground">User groups</h2>
            <p className="text-xs text-muted-foreground">Member counts include invited members.</p>
          </div>
          <span className="rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground">
            {groups.length} {groups.length === 1 ? 'group' : 'groups'}
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm min-w-[640px]">
            <thead>
              <tr className="border-b border-border bg-muted/40 text-xs font-medium text-muted-foreground">
                <th className="py-2.5 px-4">Group</th>
                <th className="py-2.5 px-3">Description</th>
                <th className="py-2.5 px-3 text-right">Members</th>
                <th className="py-2.5 px-4 text-right">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {groupsQuery.isPending ? (
                <tr>
                  <td colSpan={4} className="py-8 px-4 text-center text-xs text-muted-foreground">
                    Loading groups...
                  </td>
                </tr>
              ) : groups.length === 0 ? (
                <tr>
                  <td colSpan={4} className="py-8 px-4 text-center text-xs text-muted-foreground">
                    No user groups yet.
                  </td>
                </tr>
              ) : (
                groups.map((group) => (
                  <tr key={group.id} className="hover:bg-muted/30 transition-colors duration-150">
                    <td className="py-3 px-4">
                      <div className="font-semibold text-foreground">{group.name}</div>
                      <div className="text-xs font-mono text-muted-foreground">@{group.handle}</div>
                    </td>
                    <td className="py-3 px-3 text-xs text-muted-foreground max-w-[280px] truncate">
                      {group.description || '—'}
                    </td>
                    <td className="py-3 px-3 text-right">
                      <button
                        type="button"
                        onClick={() => setDialog({ kind: 'members', group })}
                        className="inline-flex items-center gap-1.5 rounded-md border border-border px-2 py-0.5 text-xs font-mono tabular-nums text-foreground hover:bg-accent cursor-pointer"
                        aria-label={`Manage members of ${group.name}`}
                      >
                        <Users className="h-3 w-3 opacity-75" />
                        {group.memberCount}
                      </button>
                    </td>
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={`Edit ${group.name}`}
                          onClick={() => setDialog({ kind: 'edit', group })}
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={`Delete ${group.name}`}
                          onClick={() => setDialog({ kind: 'delete', group })}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {dialog?.kind === 'create' && <UserGroupFormDialog onOpenChange={close} editing={null} members={members} />}
      {dialog?.kind === 'edit' && (
        <UserGroupFormDialog onOpenChange={close} editing={dialog.group} members={members} />
      )}
      {dialog?.kind === 'members' && (
        <UserGroupMembersDialog group={dialog.group} eligible={members} onOpenChange={close} />
      )}
      {dialog?.kind === 'delete' && <DeleteUserGroupDialog group={dialog.group} onOpenChange={close} />}
    </div>
  );
}

function DeleteUserGroupDialog({ group, onOpenChange }: { group: UserGroupResponse; onOpenChange: (open: boolean) => void }) {
  const deleteMutation = useDeleteUserGroup();
  const [error, setError] = useState<string | null>(null);

  const handleDelete = async () => {
    setError(null);
    try {
      await deleteMutation.mutateAsync(group.id);
      toast.success('User group deleted');
      onOpenChange(false);
    } catch (err) {
      setError(formatMutationError(err));
    }
  };

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className={DIALOG_CLASS} showCloseButton={false}>
        <div className="px-5 py-4 border-b border-border flex items-start justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <DialogTitle>Delete {group.name}?</DialogTitle>
            <DialogDescription className="mt-0.5">
              @{group.handle} and its {group.memberCount} memberships are removed. People keep their accounts.
            </DialogDescription>
          </div>
          <DialogClose />
        </div>
        <div className="p-5 space-y-3">
          {error && (
            <p role="alert" className={FIELD_ERROR_CLASS}>
              {error}
            </p>
          )}
        </div>
        <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-end gap-2 shrink-0">
          <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="button" variant="destructive" size="sm" disabled={deleteMutation.isPending} onClick={handleDelete}>
            Delete group
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
