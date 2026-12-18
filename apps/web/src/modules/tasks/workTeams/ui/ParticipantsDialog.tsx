import React from 'react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '../../../../components/ui/dialog';
import { PersonAvatar } from '../../../../components/profile/PersonAvatar';
import type { Team, UserProfile } from '../../../../types/achilles';
import type { Participation } from '../contract';

interface ParticipantsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  team: Team | undefined;
  link: Participation | null;
  contextName: string;
  users: UserProfile[];
  writable: boolean;
  onOpenProfile: (userId: string) => void;
  onEdit: () => void;
}

/** The clickable participant count's panel: everyone with a local role in this context, with profile links. */
export const ParticipantsDialog: React.FC<ParticipantsDialogProps> = ({
  open,
  onOpenChange,
  team,
  link,
  contextName,
  users,
  writable,
  onOpenProfile,
  onEdit,
}) => {
  const rows = link
    ? Object.entries(link.roles)
        .map(([userId, role]) => ({ userId, role, user: users.find((u) => u.id === userId) }))
        .filter((row): row is { userId: string; role: string; user: UserProfile } => Boolean(row.user))
        .sort((a, b) => {
          if (link.contactId === a.userId) return -1;
          if (link.contactId === b.userId) return 1;
          return a.user.name.localeCompare(b.user.name);
        })
    : [];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md p-0 overflow-hidden" showCloseButton={false}>
        <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <DialogTitle>{team?.name ?? 'Team'} roles</DialogTitle>
            <DialogDescription className="mt-1">{contextName}</DialogDescription>
          </div>
          <DialogClose />
        </div>
        <div className="max-h-[min(24rem,60vh)] overflow-y-auto px-3 py-2">
          {rows.length === 0 ? (
            <p className="px-2 py-6 text-center text-sm text-fg-3">No one has a role in this context yet.</p>
          ) : (
            <ul className="space-y-0.5" aria-label={`${team?.name ?? 'Team'} participants`}>
              {rows.map(({ userId, role, user }) => (
                <li key={userId} className="flex items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-hover">
                  <button
                    type="button"
                    onClick={() => {
                      onOpenChange(false);
                      onOpenProfile(userId);
                    }}
                    className="flex min-h-9 min-w-0 flex-1 items-center gap-2.5 rounded-md text-left text-sm font-medium text-foreground transition-colors duration-150 hover:text-primary cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <PersonAvatar userId={userId} name={user.name} size="sm" />
                    <span className="min-w-0 flex-1 truncate">{user.name}</span>
                  </button>
                  <span className="max-w-[45%] shrink-0 truncate text-xs text-fg-3">
                    {role}
                    {link?.contactId === userId ? ' · Contact' : ''}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-border bg-muted/35 px-5 py-3">
          {writable && link && (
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
