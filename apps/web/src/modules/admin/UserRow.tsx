import React, { useMemo, useState } from 'react';
import { toast } from 'sonner';
import type { AdminUserResponse } from '../../api/clients/adminUsers';
import { orgRoleLabel } from '../../lib/orgRoleLabel';
import {
  useDeactivateUser,
  useIssuePasswordReset,
  useReactivateUser,
  useResendInvite,
  useSetUserManager,
} from '../../api/queries/useAdminUsers';
import { Button } from '../../components/ui/button';
import { Select, type SelectOption } from '../../components/ui/select';
import { formatMutationError } from '../../api/errors';
import { MemberProfileDialog } from './MemberProfileDialog';
import { reportingLineIds } from './memberChoices';

interface UserRowProps {
  user: AdminUserResponse;
  currentUserId: string;
  eligibleManagers: readonly AdminUserResponse[];
  usersById: ReadonlyMap<string, AdminUserResponse>;
}

const STATUS_BADGE: Record<AdminUserResponse['status'], string> = {
  active: 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  invited: 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  deactivated: 'border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300',
};

export const UserRow: React.FC<UserRowProps> = ({
  user,
  currentUserId,
  eligibleManagers,
  usersById,
}) => {
  const deactivateMutation = useDeactivateUser();
  const reactivateMutation = useReactivateUser();
  const resetMutation = useIssuePasswordReset();
  const resendMutation = useResendInvite();
  const setManagerMutation = useSetUserManager();

  const [rowError, setRowError] = useState<string | null>(null);
  const [managerError, setManagerError] = useState<string | null>(null);
  const [resetIssued, setResetIssued] = useState(false);
  const [pendingManagerId, setPendingManagerId] = useState<string | undefined>(undefined);
  const [profileOpen, setProfileOpen] = useState(false);

  const isSelf = user.id === currentUserId;
  const busy =
    deactivateMutation.isPending ||
    reactivateMutation.isPending ||
    resetMutation.isPending ||
    resendMutation.isPending ||
    setManagerMutation.isPending;

  // Hides the user and their reports, so a loop is never offered. The server still refuses one that slips through.
  const loopIds = useMemo(() => reportingLineIds([...usersById.values()], user.id), [usersById, user.id]);
  const managerOptions = eligibleManagers.filter((candidate) => !loopIds.has(candidate.id));
  const currentManagerMissing =
    Boolean(user.managerId) && !managerOptions.some((m) => m.id === user.managerId);
  const currentManagerFallback = currentManagerMissing && user.managerId ? usersById.get(user.managerId) : undefined;

  const managerSelectOptions: SelectOption<string>[] = [
    { value: '', label: 'No manager' },
    ...(currentManagerFallback ? [{ value: currentManagerFallback.id, label: currentManagerFallback.displayName }] : []),
    ...managerOptions.map((m) => ({ value: m.id, label: m.displayName })),
  ];

  const handleManagerChange = async (nextValue: string) => {
    // A new choice clears the error about the old one.
    setManagerError(null);
    setPendingManagerId(nextValue);
    try {
      await setManagerMutation.mutateAsync({
        userId: user.id,
        managerId: nextValue === '' ? null : nextValue,
      });
    } catch (err) {
      setManagerError(formatMutationError(err));
    } finally {
      setPendingManagerId(undefined);
    }
  };

  const handleDeactivate = async () => {
    setRowError(null);
    try {
      await deactivateMutation.mutateAsync(user.id);
      setResetIssued(false);
    } catch (err) {
      setRowError(formatMutationError(err));
    }
  };

  const handleReactivate = async () => {
    setRowError(null);
    try {
      await reactivateMutation.mutateAsync(user.id);
    } catch (err) {
      setRowError(formatMutationError(err));
    }
  };

  const handlePasswordReset = async () => {
    setRowError(null);
    try {
      await resetMutation.mutateAsync(user.id);
      setResetIssued(true);
    } catch (err) {
      setRowError(formatMutationError(err));
    }
  };

  const handleResendInvite = async () => {
    setRowError(null);
    try {
      await resendMutation.mutateAsync(user.id);
      toast.success(`Invite sent to ${user.email}`);
    } catch (err) {
      toast.error(formatMutationError(err));
    }
  };

  const selectValue = pendingManagerId !== undefined ? pendingManagerId : (user.managerId ?? '');

  return (
    <tr
      aria-label={`${user.displayName} (${user.email})`}
      className="hover:bg-muted/30 transition-colors duration-150"
    >
      <td className="py-3 px-4">
        <div className="font-semibold text-foreground">{user.displayName}</div>
        <div className="text-xs text-muted-foreground">{user.email}</div>
        {rowError && (
          <p role="alert" className="text-xs text-destructive mt-1">
            {rowError}
          </p>
        )}
      </td>
      <td className="py-3 px-3 whitespace-nowrap">
        <span className="rounded border border-border bg-muted/50 px-2 py-0.5 text-xs font-medium text-foreground capitalize">
          {orgRoleLabel(user.role)}
        </span>
      </td>
      <td className="py-3 px-3 whitespace-nowrap">
        <span className={`rounded-md border px-2 py-0.5 text-xs font-medium capitalize ${STATUS_BADGE[user.status]}`}>
          {user.status}
        </span>
      </td>
      <td className="py-3 px-3 whitespace-nowrap">
        <Select
          size="sm"
          aria-label={`Manager for ${user.displayName}`}
          value={selectValue}
          disabled={setManagerMutation.isPending}
          onValueChange={handleManagerChange}
          options={managerSelectOptions}
          className="min-w-[10rem]"
        />
        {managerError && (
          <p role="alert" className="text-xs text-destructive mt-1 whitespace-normal max-w-[14rem]">
            {managerError}
          </p>
        )}
      </td>
      <td className="py-3 px-4 text-right whitespace-nowrap">
        <div className="inline-flex items-center justify-end gap-2 flex-wrap">
          {user.status === 'active' && !isSelf && (
            <>
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={handleDeactivate}>
                Deactivate
              </Button>
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={handlePasswordReset}>
                Send password reset
              </Button>
            </>
          )}
          {user.status === 'invited' && (
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={handleResendInvite}>
              Resend invite
            </Button>
          )}
          {user.status === 'deactivated' && !isSelf && (
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={handleReactivate}>
              Reactivate
            </Button>
          )}
          {user.role !== 'guest' && user.status !== 'deactivated' && (
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setProfileOpen(true)}>
              Profile
            </Button>
          )}
          {profileOpen && (
            <MemberProfileDialog
              user={user}
              managers={managerOptions}
              onOpenChange={(open) => !open && setProfileOpen(false)}
            />
          )}
          {resetIssued && (
            <span className="text-xs font-medium text-emerald-700 dark:text-emerald-300">
              Reset link issued
            </span>
          )}
        </div>
      </td>
    </tr>
  );
};
