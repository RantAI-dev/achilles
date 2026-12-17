import React from 'react';
import { formatMutationError } from '../../api/errors';

/** Initials for a member row whose person is not in the context list; the row still names them. */
export const InitialsAvatar: React.FC<{ name: string }> = ({ name }) => (
  <span
    aria-hidden="true"
    className="h-6 w-6 rounded-full bg-muted text-muted-foreground flex items-center justify-center text-[10px] font-semibold shrink-0"
  >
    {name
      .split(/\s+/)
      .slice(0, 2)
      .map((part) => part[0] ?? '')
      .join('')}
  </span>
);

/**
 * The pending and refusal lines under one member or grant row. Each row owns its requests,
 * so a refusal shows under its own row only and never blocks the others.
 */
export const RowRequestStatus: React.FC<{
  pending: boolean;
  error: unknown;
  /** The row starts with an avatar, so its lines start where the name does. */
  besideAvatar?: boolean;
}> = ({ pending, error, besideAvatar = true }) => (
  <>
    {pending && (
      <p role="status" className={`text-[11px] text-muted-foreground ${besideAvatar ? 'pl-9' : ''}`}>
        Saving…
      </p>
    )}
    {error != null && (
      <p role="alert" className={`text-xs text-destructive font-medium ${besideAvatar ? 'pl-9' : ''}`}>
        {typeof error === 'string' ? error : formatMutationError(error)}
      </p>
    )}
  </>
);
