import React, { useEffect, useState } from 'react';
import { UserPlus } from 'lucide-react';
import { useInviteUser } from '../../api/queries/useAdminUsers';
import type { components } from '../../api/schema.gen';
import { Button } from '../../components/ui/button';
import { Select, type SelectOption } from '../../components/ui/select';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../../components/ui/dialog';
import type { OrgRole } from '../../types/achilles';
import { formatMutationError } from '../../api/errors';
import { FIELD_ERROR_CLASS } from './adminFormStyles';
import { orgRoleLabel } from '../../lib/orgRoleLabel';

type InviteRole = components['schemas']['InviteRole'];

type InviteField = 'email' | 'displayName';
type InviteFieldErrors = Partial<Record<InviteField, string>>;

/**
 * The HTML specification's valid-email-address pattern, the same rule the browser's type="email"
 * check uses: a local part from the address chars, then dot-separated domain labels that each start
 * and end with an alphanumeric, so no empty label and no leading/trailing hyphen slips through.
 */
const EMAIL_SHAPE =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

/** Field checks for the invite form. The browser's bubbles are off, so these are the only checks. */
export function validateInvite(email: string, displayName: string): InviteFieldErrors {
  const errors: InviteFieldErrors = {};
  const trimmedEmail = email.trim();
  if (trimmedEmail === '') errors.email = 'Enter an email address.';
  else if (!EMAIL_SHAPE.test(trimmedEmail)) errors.email = 'Enter a valid email address, like name@company.com.';
  if (displayName.trim() === '') errors.displayName = 'Enter a display name.';
  return errors;
}

const ROLE_OPTIONS: ReadonlyArray<SelectOption<InviteRole>> = (['member', 'guest', 'admin', 'owner'] as const).map(
  (role) => ({ value: role, label: orgRoleLabel(role) })
);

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
  const [fieldErrors, setFieldErrors] = useState<InviteFieldErrors>({});

  useEffect(() => {
    if (open) {
      setEmail('');
      setDisplayName('');
      setRole('member');
      setError(null);
      setFieldErrors({});
    }
  }, [open]);

  // Editing a field clears its own error, so the message never outlives the value it described.
  const clearFieldError = (field: InviteField) =>
    setFieldErrors((current) => (current[field] ? { ...current, [field]: undefined } : current));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (inviteMutation.isPending) return;
    setError(null);
    const localErrors = validateInvite(email, displayName);
    setFieldErrors(localErrors);
    if (Object.keys(localErrors).length > 0) return;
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
        <form onSubmit={handleSubmit} className="flex flex-col" noValidate>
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
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  clearFieldError('email');
                }}
                aria-invalid={Boolean(fieldErrors.email)}
                placeholder="name@company.com"
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
              />
              {fieldErrors.email && <p role="alert" className={FIELD_ERROR_CLASS}>{fieldErrors.email}</p>}
            </div>

            <div className="space-y-1.5">
              <label htmlFor="invite-user-display-name" className="text-xs font-medium text-foreground block">
                Display name
              </label>
              <input
                id="invite-user-display-name"
                type="text"
                value={displayName}
                onChange={(e) => {
                  setDisplayName(e.target.value);
                  clearFieldError('displayName');
                }}
                aria-invalid={Boolean(fieldErrors.displayName)}
                placeholder="Full name"
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
              />
              {fieldErrors.displayName && (
                <p role="alert" className={FIELD_ERROR_CLASS}>
                  {fieldErrors.displayName}
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <label htmlFor="invite-user-role" className="text-xs font-medium text-foreground block">
                Role
              </label>
              <Select<InviteRole>
                id="invite-user-role"
                className="w-full"
                value={role}
                onValueChange={setRole}
                options={ROLE_OPTIONS.filter((option) => option.value !== 'owner' || callerRole === 'owner')}
              />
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
