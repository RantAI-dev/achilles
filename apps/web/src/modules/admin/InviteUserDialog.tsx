import React, { useEffect, useState } from 'react';
import { UserPlus } from 'lucide-react';
import { useInviteUser } from '../../api/queries/useAdminUsers';
import type { components } from '../../api/schema.gen';
import { Button } from '../../components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../../components/ui/dialog';
import type { OrgRole } from '../../types/achilles';
import { formatMutationError } from '../../api/errors';

type InviteRole = components['schemas']['InviteRole'];

interface InviteUserDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  callerRole: OrgRole;
}

export const InviteUserDialog: React.FC<InviteUserDialogProps> = ({
  open,
  onOpenChange,
  callerRole,
}) => {
  const inviteMutation = useInviteUser();
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [role, setRole] = useState<InviteRole>('member');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setEmail('');
      setDisplayName('');
      setRole('member');
      setError(null);
    }
  }, [open]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (inviteMutation.isPending) return;
    setError(null);
    try {
      await inviteMutation.mutateAsync({
        email: email.trim(),
        displayName: displayName.trim(),
        role,
      });
      onOpenChange(false);
    } catch (err) {
      setError(formatMutationError(err));
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md p-0 overflow-hidden" showCloseButton={false}>
        <form onSubmit={handleSubmit} className="flex flex-col">
          <div className="px-5 py-4 border-b border-border flex items-start justify-between gap-3">
            <div className="flex items-start gap-3 min-w-0">
              <div className="h-9 w-9 rounded-lg border border-border bg-muted/60 text-foreground flex items-center justify-center shrink-0">
                <UserPlus className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <DialogTitle>Invite user</DialogTitle>
                <DialogDescription className="mt-0.5">
                  Send an invitation to join the organization.
                </DialogDescription>
              </div>
            </div>
            <DialogClose />
          </div>

          <div className="p-5 space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="invite-user-email" className="text-xs font-medium text-foreground block">
                Email
              </label>
              <input
                id="invite-user-email"
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@company.com"
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="invite-user-display-name" className="text-xs font-medium text-foreground block">
                Display name
              </label>
              <input
                id="invite-user-display-name"
                type="text"
                required
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="Full name"
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="invite-user-role" className="text-xs font-medium text-foreground block">
                Role
              </label>
              <select
                id="invite-user-role"
                value={role}
                onChange={(e) => setRole(e.target.value as InviteRole)}
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
              >
                <option value="member">Member</option>
                <option value="guest">Guest</option>
                <option value="admin">Admin</option>
                {callerRole === 'owner' && <option value="owner">Owner</option>}
              </select>
            </div>

            {error && (
              <p role="alert" className="text-xs text-destructive font-medium">
                {error}
              </p>
            )}
          </div>

          <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="default" size="sm" disabled={inviteMutation.isPending}>
              Send invite
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
