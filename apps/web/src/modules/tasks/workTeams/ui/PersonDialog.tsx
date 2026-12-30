import React, { useEffect, useMemo, useState } from 'react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '../../../../components/ui/dialog';
import { Select, type SelectOption } from '../../../../components/ui/select';
import { PersonAvatar } from '../../../../components/profile/PersonAvatar';
import { usePhoneBack } from '../../../../lib/usePhoneBack';
import type { UserProfile } from '../../../../types/achilles';
import type { ContextKey, Contributor, WorkTeams } from '../contract';
import { contextName, InlineAlert } from './WorkTeamBits';

interface PersonDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workTeams: WorkTeams;
  contextKey: ContextKey;
  users: UserProfile[];
  existing?: Contributor;
}

/** Add or edit one direct contributor in a context without changing any team. */
export const PersonDialog: React.FC<PersonDialogProps> = ({
  open,
  onOpenChange,
  workTeams,
  contextKey,
  users,
  existing,
}) => {
  const [userId, setUserId] = useState('');
  const [role, setRole] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  usePhoneBack(open, () => onOpenChange(false));
  const contextNameValue = contextName(workTeams.contexts, contextKey);

  const availablePeople = useMemo(() => {
    const taken = new Set(
      workTeams.contributors.filter((c) => c.context === contextKey).map((c) => c.userId)
    );
    return users
      .filter((u) => u.orgRole !== 'guest' && (!taken.has(u.id) || u.id === existing?.userId))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [users, workTeams.contributors, contextKey, existing?.userId]);

  useEffect(() => {
    if (!open) return;
    setUserId(existing?.userId ?? '');
    setRole(existing?.role ?? '');
    setError(null);
    setConfirmRemove(false);
  }, [open, existing?.userId, existing?.role]);

  const options: SelectOption[] = availablePeople.map((u) => ({ value: u.id, label: u.name }));
  const selectedPerson = users.find((u) => u.id === userId);
  const personName = existing ? users.find((u) => u.id === existing.userId)?.name ?? existing.userId : selectedPerson?.name ?? 'This person';

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedRole = role.trim();
    if (trimmedRole.length < 1 || trimmedRole.length > 60) {
      setError('Enter a role of 1 to 60 characters.');
      return;
    }
    if (!existing && !userId) {
      setError('Choose a person to add.');
      return;
    }
    const problem = workTeams.savePerson(
      { context: contextKey, userId: existing?.userId ?? userId, role: trimmedRole },
      existing ? 'edit' : 'create'
    );
    if (problem) {
      setError(problem);
      return;
    }
    onOpenChange(false);
  };

  const remove = () => {
    if (!existing) return;
    const problem = workTeams.removePerson(contextKey, existing.userId);
    if (problem) {
      setError(problem);
      return;
    }
    onOpenChange(false);
  };

  if (open && confirmRemove && existing) {
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-w-md p-0 overflow-hidden" showCloseButton={false}>
          <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
            <div className="min-w-0">
              <DialogTitle>Remove {personName} from {contextNameValue}?</DialogTitle>
              <DialogDescription className="mt-1">
                This removes the local Individual role only. Directory membership, access and ACL, assigned work and history stay
                unchanged.
              </DialogDescription>
            </div>
            <DialogClose />
          </div>
          <div className="space-y-3 px-5 py-4">
            {error && <InlineAlert>{error}</InlineAlert>}
            <p className="text-xs leading-relaxed text-fg-3">
              {personName} keeps any team roles in this context and can be added again later.
            </p>
          </div>
          <div className="flex items-center justify-end gap-2 border-t border-border bg-muted/35 px-5 py-3">
            <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmRemove(false)}>
              Keep person
            </Button>
            <Button type="button" variant="destructive" size="sm" onClick={remove}>
              Remove contributor
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md p-0 overflow-hidden" showCloseButton={false}>
        <form onSubmit={submit}>
          <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
            <div className="min-w-0">
              <DialogTitle>{existing ? 'Edit contributor' : 'Add person'}</DialogTitle>
              <DialogDescription className="mt-1">
                {contextNameValue} · Only this roster changes. Membership and permissions stay the same.
              </DialogDescription>
            </div>
            <DialogClose />
          </div>
          <div className="space-y-4 px-5 py-4">
            {existing ? (
              <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                <PersonAvatar userId={existing.userId} name={personName} size="sm" />
                {personName}
              </div>
            ) : (
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-foreground">Person</span>
                <Select
                  value={userId}
                  onValueChange={(next) => {
                    setUserId(next);
                    setError(null);
                  }}
                  options={options}
                  placeholder="Choose a person"
                  aria-label="Person"
                  className="w-full"
                />
              </div>
            )}
            <label className="block space-y-1.5">
              <span className="block text-xs font-medium text-foreground">Role in {contextNameValue}</span>
              <input
                type="text"
                autoFocus={Boolean(existing)}
                value={role}
                onChange={(e) => {
                  setRole(e.target.value);
                  setError(null);
                }}
                maxLength={60}
                placeholder="e.g. Legal reviewer"
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10"
              />
            </label>
            <p className="text-xs leading-relaxed text-fg-3">
              A direct contributor does not need a team, and can have a different role from any team role in the same context.
            </p>
            {error && <InlineAlert>{error}</InlineAlert>}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/35 px-5 py-3">
            {existing ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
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
              <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={!existing && !userId}>
                {existing ? 'Save changes' : 'Add person'}
              </Button>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
