import { useMemo, useState } from 'react';
import { UserPlus } from 'lucide-react';
import { useAdminUsers } from '../../api/queries/useAdminUsers';
import { Button } from '../../components/ui/button';
import { useAchilles } from '../../store/AchillesContext';
import { formatMutationError } from '../../api/errors';
import { InviteUserDialog } from './InviteUserDialog';
import { UserRow } from './UserRow';

export function UsersTab() {
  const { currentUser } = useAchilles();
  const usersQuery = useAdminUsers();
  const [inviteOpen, setInviteOpen] = useState(false);

  const users = usersQuery.data ?? [];
  const eligibleManagers = useMemo(
    () => users.filter((u) => u.status === 'active' && u.role !== 'guest'),
    [users]
  );
  const usersById = useMemo(() => new Map(users.map((u) => [u.id, u])), [users]);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">
          Manage organization members, reporting managers, access status, and password resets.
        </p>
        <Button type="button" variant="default" size="sm" onClick={() => setInviteOpen(true)}>
          <UserPlus className="h-4 w-4" />
          <span>Invite user</span>
        </Button>
      </div>

      {usersQuery.isError && (
        <div
          role="alert"
          className="rounded-lg border border-destructive/35 bg-destructive/[0.06] px-4 py-3 flex items-center justify-between gap-3"
        >
          <span className="text-xs text-destructive font-medium">
            {formatMutationError(usersQuery.error)}
          </span>
          <Button type="button" variant="outline" size="sm" onClick={() => void usersQuery.refetch()}>
            Retry
          </Button>
        </div>
      )}

      <div className="rounded-lg border border-border bg-card overflow-hidden shadow-2xs">
        <div className="px-4 py-3 border-b border-border flex items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-foreground">Organization Users</h2>
            <p className="text-xs text-muted-foreground">
              All invited, active, and deactivated accounts
            </p>
          </div>
          <span className="rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground">
            {users.length} {users.length === 1 ? 'user' : 'users'}
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm min-w-[740px]">
            <thead>
              <tr className="border-b border-border bg-muted/40 text-xs font-medium text-muted-foreground">
                <th className="py-2.5 px-4">User</th>
                <th className="py-2.5 px-3">Role</th>
                <th className="py-2.5 px-3">Status</th>
                <th className="py-2.5 px-3">Manager</th>
                <th className="py-2.5 px-4 text-right">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {usersQuery.isPending ? (
                <tr>
                  <td colSpan={5} className="py-8 px-4 text-center text-xs text-muted-foreground">
                    Loading users...
                  </td>
                </tr>
              ) : users.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-8 px-4 text-center text-xs text-muted-foreground">
                    No users found.
                  </td>
                </tr>
              ) : (
                users.map((user) => (
                  <UserRow
                    key={user.id}
                    user={user}
                    currentUserId={currentUser.id}
                    eligibleManagers={eligibleManagers}
                    usersById={usersById}
                  />
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      <InviteUserDialog
        open={inviteOpen}
        onOpenChange={setInviteOpen}
        callerRole={currentUser.orgRole}
      />
    </div>
  );
}
