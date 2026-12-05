import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import type { AdminConversation, AdminChatState } from '../../api/clients/adminChats';
import { formatMutationError } from '../../api/errors';
import { useAdminChatActions, useAdminConversations, useAssignableUsers } from '../../api/queries/useAdminChats';
import { Button } from '../../components/ui/button';
import { Tooltip, TooltipProvider } from '../../components/ui/tooltip';
import { useAchilles } from '../../store/AchillesContext';
import { AssignOwnerDialog } from './AssignOwnerDialog';
import { RestoreConversationDialog } from './RestoreConversationDialog';

const FILTERS: Array<{ state: AdminChatState; label: string; empty: string }> = [
  { state: 'orphaned', label: 'Orphaned', empty: 'No channel is orphaned. Every live channel has an active member.' },
  { state: 'archived', label: 'Archived', empty: 'No channel is archived.' },
  { state: 'dissolved', label: 'Dissolved', empty: 'No channel is dissolved.' },
];

const ORPHAN_HINT = 'No one left can run this group. Assign an owner first.';

/** The date a row shows: the time of the change its filter sorts by. */
function relevantDate(row: AdminConversation): string {
  const iso =
    row.state === 'dissolved' ? row.dissolvedAt : row.state === 'archived' ? row.archivedAt : row.createdAt;
  return iso ? new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '—';
}

function statusLabel(row: AdminConversation): string {
  if (row.dissolvedAt) return 'Dissolved';
  if (row.archivedAt) return 'Archived';
  return 'Active';
}

/** Restore on dissolved rows; assign an owner where none can run the group; unarchive archived rows. */
export function ChatsTab() {
  const { currentUser } = useAchilles();
  const [state, setState] = useState<AdminChatState>('orphaned');
  const listQuery = useAdminConversations(state);
  const usersQuery = useAssignableUsers(true);
  const actions = useAdminChatActions();
  const [restoreTarget, setRestoreTarget] = useState<AdminConversation | null>(null);
  const [assignTarget, setAssignTarget] = useState<AdminConversation | null>(null);

  const rows = listQuery.data?.pages.flatMap((page) => page.data) ?? [];
  const users = usersQuery.data ?? [];
  const usersById = useMemo(() => new Map(users.map((u) => [u.id, u.displayName])), [users]);
  const filter = FILTERS.find((f) => f.state === state) ?? FILTERS[0];

  const nameOf = (id: string | null | undefined) => (id ? (usersById.get(id) ?? '—') : 'No owner');

  const restore = async (row: AdminConversation) => {
    try {
      await actions.restore.mutateAsync(row.id);
      toast.success('Group restored. Assign an owner, then unarchive it.');
      setRestoreTarget(null);
    } catch (err) {
      toast.error(formatMutationError(err));
    }
  };

  const assign = async (row: AdminConversation, userId: string) => {
    try {
      await actions.assignOwner.mutateAsync({ id: row.id, userId });
      toast.success(userId === currentUser.id ? 'You are now the owner' : 'Owner assigned');
      setAssignTarget(null);
    } catch (err) {
      toast.error(formatMutationError(err));
    }
  };

  const unarchive = async (row: AdminConversation) => {
    try {
      await actions.unarchive.mutateAsync(row.id);
      toast.success('Group unarchived');
    } catch (err) {
      toast.error(formatMutationError(err));
    }
  };

  return (
    <TooltipProvider>
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground">
            Channels of the organization that need an owner, archived channels and dissolved channels.
          </p>
          <div role="group" aria-label="Filter channels" className="flex gap-1">
            {FILTERS.map((f) => (
              <Button
                key={f.state}
                type="button"
                size="sm"
                variant={f.state === state ? 'default' : 'outline'}
                aria-pressed={f.state === state}
                onClick={() => setState(f.state)}
              >
                {f.label}
              </Button>
            ))}
          </div>
        </div>

        {listQuery.isError && (
          <div
            role="alert"
            className="rounded-lg border border-destructive/35 bg-destructive/[0.06] px-4 py-3 flex items-center justify-between gap-3"
          >
            <span className="text-xs text-destructive font-medium">{formatMutationError(listQuery.error)}</span>
            <Button type="button" variant="outline" size="sm" onClick={() => void listQuery.refetch()}>
              Retry
            </Button>
          </div>
        )}

        <div className="rounded-lg border border-border bg-card overflow-hidden shadow-2xs">
          {listQuery.isPending || rows.length === 0 ? (
            // Outside the wide table, so the text stays in view on a narrow screen.
            <p className="py-8 px-4 text-center text-xs text-muted-foreground">
              {listQuery.isPending ? 'Loading channels...' : filter.empty}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm min-w-[860px]">
                <thead>
                  <tr className="border-b border-border bg-muted/40 text-xs font-medium text-muted-foreground">
                    <th className="py-2.5 px-4">Name</th>
                    <th className="py-2.5 px-3">State</th>
                    <th className="py-2.5 px-3">Members</th>
                    <th className="py-2.5 px-3">Owner</th>
                    <th className="py-2.5 px-3">Created by</th>
                    <th className="py-2.5 px-3">{filter.label === 'Dissolved' ? 'Dissolved' : filter.label === 'Archived' ? 'Archived' : 'Created'}</th>
                    {/* Sticky on the right: the actions stay in view while a narrow table scrolls sideways. */}
                    <th className="sticky right-0 z-10 bg-muted py-2.5 px-4 text-right shadow-[-8px_0_8px_-8px_rgba(0,0,0,0.25)]">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {rows.map((row) => {
                      const dissolved = row.dissolvedAt != null;
                      const archived = row.archivedAt != null && !dissolved;
                      // The server's rule is "no eligible owner". Deactivation demotes an owner in the same
                      // transaction, so a row with an owner who cannot run it is not reachable through the API.
                      const canAssign = !dissolved && (row.isOrphaned || row.ownerId == null);
                      return (
                        <tr key={row.id}>
                          <td className="py-2.5 px-4 font-medium text-foreground">{row.name ?? 'Unnamed channel'}</td>
                          <td className="py-2.5 px-3 text-xs whitespace-nowrap">
                            {statusLabel(row)}
                            {row.isOrphaned && !dissolved && (
                              <span className="ml-2 rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">
                                Orphaned
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 px-3 font-mono tabular-nums">{row.memberCount}</td>
                          <td className="py-2.5 px-3">{nameOf(row.ownerId)}</td>
                          <td className="py-2.5 px-3">{nameOf(row.createdBy)}</td>
                          <td className="py-2.5 px-3 text-xs text-muted-foreground">{relevantDate(row)}</td>
                          <td className="sticky right-0 z-[1] bg-card py-2.5 px-4 shadow-[-8px_0_8px_-8px_rgba(0,0,0,0.25)]">
                            <div className="flex justify-end gap-2 whitespace-nowrap">
                              {dissolved && (
                                <Button type="button" size="sm" variant="outline" onClick={() => setRestoreTarget(row)}>
                                  Restore
                                </Button>
                              )}
                              {canAssign && (
                                <Button type="button" size="sm" variant="outline" onClick={() => setAssignTarget(row)}>
                                  Assign owner
                                </Button>
                              )}
                              {archived && (
                                <Tooltip content={row.isOrphaned ? ORPHAN_HINT : 'Unarchive this group'}>
                                  <span className="inline-flex">
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="outline"
                                      disabled={row.isOrphaned || actions.unarchive.isPending}
                                      onClick={() => void unarchive(row)}
                                    >
                                      Unarchive
                                    </Button>
                                  </span>
                                </Tooltip>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </div>
          )}
          {listQuery.hasNextPage && (
            <div className="px-4 py-3 border-t border-border flex justify-center">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={listQuery.isFetchingNextPage}
                onClick={() => void listQuery.fetchNextPage()}
              >
                {listQuery.isFetchingNextPage ? 'Loading...' : 'Load more'}
              </Button>
            </div>
          )}
        </div>
      </div>

      <RestoreConversationDialog
        open={restoreTarget !== null}
        groupName={restoreTarget?.name ?? 'this group'}
        pending={actions.restore.isPending}
        onOpenChange={(open) => !open && setRestoreTarget(null)}
        onConfirm={() => restoreTarget && void restore(restoreTarget)}
      />

      <AssignOwnerDialog
        // A new key per row resets the picker, so every open starts on the caller.
        key={assignTarget?.id ?? 'closed'}
        open={assignTarget !== null}
        groupName={assignTarget?.name ?? 'this group'}
        users={users}
        currentUserId={currentUser.id}
        pending={actions.assignOwner.isPending}
        onOpenChange={(open) => !open && setAssignTarget(null)}
        onConfirm={(userId) => assignTarget && void assign(assignTarget, userId)}
      />
    </TooltipProvider>
  );
}
