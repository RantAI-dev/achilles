import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useVersionAtOpen } from '../heldVersion';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '../../../../components/ui/dialog';
import { formatUserFacingError, isApiError } from '../../../../api/errors';
import type {
  ContributorRow,
  CreateContributor,
  UpdateContributor,
} from '../../../../api/clients/work/contexts';
import { randomUuid } from '../../../../lib/randomUuid';
import { usePhoneBack } from '../../../../lib/usePhoneBack';
import type { UserProfile } from '../../../../types/achilles';
import { useWorkApi } from './data';
import { activeUsersOf, findUser, type ContextTarget } from './identity';
import {
  Field,
  InlineAlert,
  StatusNote,
  dialogContentClass,
  inputClass,
  selectClass,
} from './shared';

export const ContributorDialog: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: ContextTarget;
  existing?: ContributorRow;
  contributors: ContributorRow[];
  users: UserProfile[];
  canManage: boolean;
}> = ({ open, onOpenChange, target, existing, contributors, users, canManage }) => {
  const { client, queryClient } = useWorkApi();
  const editing = Boolean(existing);
  const activeUsers = useMemo(() => activeUsersOf(users), [users]);
  const [openedVersion, retakeVersion] = useVersionAtOpen(open, existing?.version ?? 0, existing?.userId);
  const [userId, setUserId] = useState(existing?.userId ?? '');
  const [role, setRole] = useState(existing?.roleLabel ?? '');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  usePhoneBack(open, () => {
    if (pending) return false;
    onOpenChange(false);
  });
  const keyRef = useRef(randomUuid());

  const takenIds = useMemo(
    () => new Set(contributors.map((row) => row.userId).filter((id) => id !== existing?.userId)),
    [contributors, existing?.userId],
  );
  const candidates = useMemo(
    () =>
      activeUsers.filter(
        (user) => !takenIds.has(user.id) && (!editing || user.id === existing?.userId),
      ),
    [activeUsers, takenIds, editing, existing?.userId],
  );
  const selectedUser = findUser(users, editing ? existing?.userId : userId);
  const displayName = existing?.displayName ?? selectedUser?.name ?? 'This person';

  useEffect(() => {
    if (!open) return;
    keyRef.current = randomUuid();
    setUserId(existing?.userId ?? '');
    setRole(existing?.roleLabel ?? '');
    setError(null);
    setPending(false);
    setConfirmRemove(false);
    // Seed draft only when opening or switching person; version refresh keeps the draft.
  }, [open, existing?.userId]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    if (!canManage || target.archived) {
      setError('This roster is read only.');
      return;
    }
    const trimmedRole = role.trim();
    if (trimmedRole.length < 1 || trimmedRole.length > 60) {
      setError('Enter a role of 1 to 60 characters.');
      return;
    }
    const chosenUser = editing ? existing?.userId ?? '' : userId;
    if (!chosenUser) {
      setError('Choose a person to add.');
      return;
    }
    if (!editing && !candidates.some((user) => user.id === chosenUser)) {
      setError('Choose an active person who is not already a contributor.');
      return;
    }
    setPending(true);
    try {
      if (editing && existing) {
        const body: UpdateContributor = {
          roleLabel: trimmedRole,
          expectedVersion: openedVersion,
        };
        if (target.kind === 'project') {
          await client.updateProjectContributor(target.id, existing.userId, body);
        } else {
          await client.updateProductContributor(target.id, existing.userId, body);
        }
      } else {
        const body: CreateContributor = { userId: chosenUser, roleLabel: trimmedRole };
        if (target.kind === 'project') {
          await client.addProjectContributor(target.id, body, keyRef.current);
        } else {
          await client.addProductContributor(target.id, body, keyRef.current);
        }
      }
      await queryClient.invalidateQueries({ queryKey: ['work'] });
      setPending(false);
      onOpenChange(false);
    } catch (err) {
      if (isApiError(err, 'conflict')) {
        await queryClient.invalidateQueries({ queryKey: ['work'] });
        await retakeVersion();
        setError('This contributor changed. The latest values are loaded; review your draft and save again.');
      } else {
        setError(formatUserFacingError(err, 'The contributor could not be saved. Try again.'));
      }
      setPending(false);
    }
  };

  const remove = async () => {
    if (!existing || !canManage || pending) return;
    setPending(true);
    setError(null);
    try {
      if (target.kind === 'project') {
        await client.removeProjectContributor(target.id, existing.userId, openedVersion);
      } else {
        await client.removeProductContributor(target.id, existing.userId, openedVersion);
      }
      await queryClient.invalidateQueries({ queryKey: ['work'] });
      setPending(false);
      onOpenChange(false);
    } catch (err) {
      if (isApiError(err, 'conflict')) {
        await queryClient.invalidateQueries({ queryKey: ['work'] });
        await retakeVersion();
        setError('This contributor changed. The latest values are loaded; review and try again.');
      } else {
        setError(formatUserFacingError(err, 'The contributor could not be removed. Try again.'));
      }
      setPending(false);
    }
  };

  if (open && confirmRemove && existing) {
    return (
      <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
        <DialogContent className="max-w-md p-0 overflow-hidden" showCloseButton={false}>
          <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
            <div className="min-w-0">
              <DialogTitle>
                Remove {displayName} from {target.name}?
              </DialogTitle>
              <DialogDescription className="mt-1">
                They no longer show as a contributor here. Their access, assigned work and history stay the same.
              </DialogDescription>
            </div>
            <DialogClose disabled={pending} />
          </div>
          <div className="space-y-3 px-5 py-4">
            <InlineAlert>{error}</InlineAlert>
            <p className="text-xs leading-relaxed text-fg-3">
              {displayName} keeps any team roles in this context and can be added again later.
            </p>
          </div>
          <div className="flex items-center justify-end gap-2 border-t border-border bg-muted/35 px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => setConfirmRemove(false)}>
              Keep person
            </Button>
            <Button type="button" variant="destructive" size="sm" disabled={pending} onClick={() => void remove()}>
              {pending ? 'Removing…' : 'Remove contributor'}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent
        title={editing ? 'Edit contributor' : 'Add person'}
        description={`${target.name} · Only this roster changes. Membership and permissions stay the same.`}
        className={dialogContentClass}
      >
        <form onSubmit={submit} noValidate className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <InlineAlert>{error}</InlineAlert>
            {!canManage && (
              <p role="status" className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-fg-2">
                Read only · You can view this contributor but cannot change it.
              </p>
            )}
            {editing ? (
              <p className="text-sm font-medium text-foreground">{displayName}</p>
            ) : (
              <Field label="Person" htmlFor="contributor-person">
                <select
                  id="contributor-person"
                  value={userId}
                  disabled={pending || !canManage}
                  onChange={(event) => {
                    setUserId(event.target.value);
                    setError(null);
                  }}
                  className={selectClass}
                >
                  <option value="">Choose a person</option>
                  {candidates.map((user) => (
                    <option key={user.id} value={user.id}>
                      {user.name}
                      {user.role ? ` · ${user.role}` : ''}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            <Field label={`Role in ${target.name}`} htmlFor="contributor-role">
              <input
                id="contributor-role"
                type="text"
                value={role}
                maxLength={60}
                disabled={pending || !canManage}
                placeholder="e.g. Legal reviewer"
                onChange={(event) => {
                  setRole(event.target.value);
                  setError(null);
                }}
                className={inputClass}
              />
            </Field>
            <p className="text-xs leading-relaxed text-fg-3">
              They take part without joining a team. This does not give them access.
            </p>
            {pending && <StatusNote busy>{editing ? 'Saving contributor…' : 'Adding contributor…'}</StatusNote>}
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/35 px-5 py-3">
            {editing && existing ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending || !canManage}
                onClick={() => {
                  setError(null);
                  setConfirmRemove(true);
                }}
                className="text-destructive hover:text-destructive"
              >
                Remove contributor
              </Button>
            ) : (
              <span />
            )}
            <div className="flex items-center gap-2">
              <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={pending || !canManage || (!editing && !userId)}>
                {editing ? 'Save changes' : 'Add person'}
              </Button>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
