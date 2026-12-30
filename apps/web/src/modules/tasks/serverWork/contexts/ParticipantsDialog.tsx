import React from 'react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '../../../../components/ui/dialog';
import { PersonAvatar } from '../../../../components/profile/PersonAvatar';
import type { TeamRosterRow } from '../../../../api/clients/work/contexts';
import type { UserProfile } from '../../../../types/achilles';
import { findUser } from './identity';
import { useUnknownName } from '../unknownName';

export const ParticipantsDialog: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  row: TeamRosterRow | undefined;
  contextName: string;
  users: UserProfile[];
  canEdit: boolean;
  onEdit: () => void;
}> = ({ open, onOpenChange, row, contextName, users, canEdit, onEdit }) => {
  const unknownName = useUnknownName();
  if (!row) return null;
  const rows = row.participants
    .map((participant) => ({
      userId: participant.userId,
      roleLabel: participant.roleLabel,
      user: findUser(users, participant.userId),
    }))
    .sort((a, b) => {
      if (row.contactId === a.userId) return -1;
      if (row.contactId === b.userId) return 1;
      return (a.user?.name ?? '').localeCompare(b.user?.name ?? '');
    });

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onOpenChange(false)}>
      <DialogContent className="max-w-md p-0 overflow-hidden" showCloseButton={false}>
        <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <DialogTitle>{row.teamName} roles</DialogTitle>
            <DialogDescription className="mt-1">{contextName}</DialogDescription>
          </div>
          <DialogClose />
        </div>
        <div className="max-h-[min(24rem,60vh)] overflow-y-auto px-3 py-2">
          {rows.length === 0 ? (
            <p className="px-2 py-6 text-center text-sm text-fg-3">No one has a role in this context yet.</p>
          ) : (
            <ul aria-label={`${row.teamName} participants`} className="space-y-0.5">
              {rows.map(({ userId, roleLabel, user }) => (
                <li key={userId} className="flex items-center gap-3 rounded-lg px-2 py-1.5">
                  {user ? (
                    <>
                      <PersonAvatar userId={userId} name={user.name} size="sm" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium text-foreground">{user.name}</span>
                        {user.role && <span className="block truncate text-xs text-fg-3">{user.role}</span>}
                      </span>
                    </>
                  ) : (
                    <span className="min-w-0 flex-1 text-sm text-fg-2">{unknownName}</span>
                  )}
                  <span className="max-w-[45%] shrink-0 truncate text-xs text-fg-3">
                    {roleLabel}
                    {row.contactId === userId ? ' · Contact' : ''}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-border bg-muted/35 px-5 py-3">
          {canEdit && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                onOpenChange(false);
                onEdit();
              }}
            >
              Edit roles
            </Button>
          )}
          <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
};
