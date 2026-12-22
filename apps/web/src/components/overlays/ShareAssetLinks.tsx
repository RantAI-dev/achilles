import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useAccess } from '../../api/AccessProvider';
import type { ShareLinkResponse } from '../../api/clients/workspace';
import { formatMutationError } from '../../api/errors';
import { useDirectory } from '../../api/queries/useContacts';
import {
  useCreateShareLink,
  useRevokeShareLink,
  useUpdateShareLink,
} from '../../api/queries/useWorkspaceShareLinks';
import { MAX_TIMER_MS } from '../../modules/workspace/shareLinkOpened';
import { useAchilles } from '../../store/AchillesContext';
import { Button } from '../ui/button';
import { Select } from '../ui/select';
import { RowRequestStatus } from './memberRowParts';
import { expiryDateRange, pickedExpiry, presetExpiry } from './shareExpiry';
import { spacePeopleCandidates } from './spacePeople';
import {
  clampShareRole,
  isAboveCeiling,
  shareCeiling,
  shareRoleLabel,
  shareRoleOptions,
  type ShareRole,
} from './shareRoles';

const STATUS_LABELS: Record<string, string> = {
  live: 'Active',
  expired: 'Expired',
  revoked: 'Revoked',
  creator_inactive: 'Creator no longer has access',
};

function statusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status.charAt(0).toUpperCase() + status.slice(1);
}

function audienceLabel(audience: string, orgName: string): string {
  return audience === 'members_and_guests'
    ? `People and guests in ${orgName}`
    : `People in ${orgName}`;
}

function dateLabel(instant: string, withTime = false): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: withTime ? 'short' : undefined,
  }).format(new Date(instant));
}

function expiryLabel({ expiresAt, status }: ShareLinkResponse): string {
  if (!expiresAt) return 'No expiry';
  const past = status === 'expired' || Date.parse(expiresAt) <= Date.now();
  return `${past ? 'Expired' : 'Expires'} ${dateLabel(expiresAt)}`;
}

/** A link whose creator lost access opens again once they have it back, so it can be ended too. */
function canRevoke(link: ShareLinkResponse): boolean {
  return link.status === 'live' || link.status === 'creator_inactive';
}

interface LinkRowProps {
  assetId: string;
  link: ShareLinkResponse;
  ceiling: ShareRole;
  orgName: string;
  creatorName: string;
}

/**
 * One share link. The row owns its requests: a role or expiry change and a revoke run here
 * alone, and a refusal shows under this row. The role changes on a live link only. The expiry
 * also changes on an expired link, which brings it back: the row warns about that first, since
 * anyone still holding the address gets in again. In place of a revoked link, a new one is made.
 */
const LinkRow: React.FC<LinkRowProps> = ({ assetId, link, ceiling, orgName, creatorName }) => {
  const updateLink = useUpdateShareLink();
  const revokeLink = useRevokeShareLink();
  const [confirmingRevoke, setConfirmingRevoke] = useState(false);
  const revokeButton = useRef<HTMLButtonElement>(null);
  const [expiryPick, setExpiryPick] = useState('');
  const [customDate, setCustomDate] = useState('');
  const [dateError, setDateError] = useState<string | null>(null);

  // The fetched status goes stale while the dialog stays open: a link whose end date passes
  // here turns expired on its own, warning and all, without waiting for a refetch.
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!link.expiresAt) return;
    const end = Date.parse(link.expiresAt);
    if (Number.isNaN(end)) return;
    // A wait past the largest setTimeout delay would fire at once and never run again, so
    // cap each arm and arm the next when it ends, until the end date is reached.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      const delay = end - Date.now();
      if (delay <= 0) {
        setNowMs(Date.now());
        return;
      }
      timer = setTimeout(arm, Math.min(delay + 25, MAX_TIMER_MS));
    };
    arm();
    // Timers stand still while the computer sleeps: on return, measure the time again.
    const onReturn = () => setNowMs(Date.now());
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('focus', onReturn);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('focus', onReturn);
    };
  }, [link.expiresAt]);
  const expired =
    link.status === 'expired' ||
    (link.status === 'live' && link.expiresAt != null && Date.parse(link.expiresAt) <= nowMs);
  const live = link.status === 'live' && !expired;
  const linkName = `link by ${creatorName}, ${dateLabel(link.createdAt, true)}`;
  const pending = updateLink.isPending || revokeLink.isPending;
  const error = dateError ?? updateLink.error ?? revokeLink.error;

  const patch = (body: { role?: ShareRole; expiresAt?: string | null }, onSuccess?: () => void) => {
    revokeLink.reset();
    setDateError(null);
    updateLink.mutate({ assetId, linkId: link.id, body }, { onSuccess });
  };

  const setCustomExpiry = () => {
    const result = pickedExpiry(customDate);
    if ('error' in result) {
      setDateError(result.error);
      return;
    }
    // The date field stays until the change is in, so a refused date can be fixed.
    patch({ expiresAt: result.instant }, () => setExpiryPick(''));
  };

  return (
    <div className="px-3 py-2 space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium text-foreground">
          {shareRoleLabel(link.role)}
        </span>
        <span className="text-xs text-muted-foreground">{statusLabel(expired ? 'expired' : link.status)}</span>
      </div>
      <p className="text-[11px] text-muted-foreground">
        {audienceLabel(link.audience, orgName)} · {expiryLabel(link)} · Created by{' '}
        {creatorName}, {dateLabel(link.createdAt, true)}
      </p>
      {expired && (
        <p className="text-[11px] text-muted-foreground">
          This link has expired. Setting a new expiry, or choosing No end date, will make it work
          again for anyone who still has its address.
        </p>
      )}
      {(canRevoke(link) || expired) && (
        <div className="flex flex-wrap items-center gap-2">
          {live && !isAboveCeiling(link.role, ceiling) && (
            <Select
              value={link.role as ShareRole}
              disabled={pending}
              onValueChange={(role) => patch({ role })}
              options={shareRoleOptions(ceiling)}
              aria-label={`Role for ${linkName}`}
              className="w-28 shrink-0"
              size="sm"
            />
          )}
          {(live || expired) && (
            <Select
              value={expiryPick}
              disabled={pending}
              onValueChange={(value) => {
                // Back to the placeholder after a pick: the row's text says when the link expires.
                setExpiryPick(value === 'custom' ? value : '');
                if (value === 'none') patch({ expiresAt: null });
                else if (value !== 'custom') patch({ expiresAt: presetExpiry(Number(value)) });
              }}
              options={[
                ...(link.expiresAt ? [{ value: 'none', label: 'No end date' }] : []),
                { value: '7', label: '7 days' },
                { value: '30', label: '30 days' },
                { value: '90', label: '90 days' },
                { value: 'custom', label: 'Pick a date' },
              ]}
              placeholder="Change expiry"
              aria-label={`Expiry for ${linkName}`}
              className="w-36 shrink-0"
              size="sm"
            />
          )}
          {(live || expired) && expiryPick === 'custom' && (
            <>
              <input
                type="date"
                value={customDate}
                {...expiryDateRange()}
                onChange={(e) => setCustomDate(e.target.value)}
                aria-label={`Expiry date for ${linkName}`}
                className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground focus:outline-none focus:border-primary"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending}
                onClick={setCustomExpiry}
                aria-label={`Set expiry for ${linkName}`}
              >
                Set expiry
              </Button>
            </>
          )}
          {canRevoke(link) && (
            <Button
              ref={revokeButton}
              type="button"
              variant="ghost"
              size="sm"
              disabled={pending}
              onClick={() => setConfirmingRevoke(true)}
              aria-label={`Revoke ${linkName}`}
            >
              Revoke
            </Button>
          )}
        </div>
      )}
      {canRevoke(link) && confirmingRevoke && (
        <div className="space-y-1.5">
          <p className="text-xs text-foreground">
            {link.status === 'creator_inactive'
              ? 'Revoke this link? It stays off, also if its creator gets access back.'
              : 'Revoke this link? Anyone who has access only through it will lose access.'}
          </p>
          <div className="flex gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pending}
              onClick={() => {
                updateLink.reset();
                setDateError(null);
                revokeLink.mutate({ assetId, linkId: link.id });
              }}
            >
              Yes, revoke
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={pending}
              onClick={() => {
                setConfirmingRevoke(false);
                revokeButton.current?.focus();
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}
      <RowRequestStatus pending={pending} error={error} besideAvatar={false} />
    </div>
  );
};

interface ShareAssetLinksProps {
  assetId: string;
  /** The sharer's fixed access role; what may be given comes from its ceiling. */
  accessRole: string;
  links: ShareLinkResponse[];
  orgName: string;
}

/**
 * The file's share links, newest first, and the form that makes a new one. A new link's
 * address is shown once, here and nowhere else: it lives only in this section's state, so
 * it leaves memory when the dialog closes (the section unmounts) or another link is made.
 */
export const ShareAssetLinks: React.FC<ShareAssetLinksProps> = ({
  assetId,
  accessRole,
  links,
  orgName,
}) => {
  const { users } = useAchilles();
  const { canAccess } = useAccess();
  const directoryQuery = useDirectory({ enabled: canAccess('contacts') });
  const createLink = useCreateShareLink();
  const ceiling = shareCeiling(accessRole);

  const [role, setRole] = useState<ShareRole>('commenter');
  const effectiveRole = clampShareRole(role, ceiling);
  const [audience, setAudience] = useState('members');
  const [expiryPick, setExpiryPick] = useState('none');
  const [customDate, setCustomDate] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [createdUrl, setCreatedUrl] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const linkFieldRef = useRef<HTMLInputElement>(null);

  const namesById = useMemo(
    () => new Map(spacePeopleCandidates(directoryQuery.data, users).map((u) => [u.id, u.name])),
    [directoryQuery.data, users]
  );
  const nameOf = (userId: string) => namesById.get(userId) ?? 'Unknown person';

  // A revoked link takes its buttons with it; focus returns to the heading, as for people.
  const heading = useRef<HTMLSpanElement>(null);
  const revocable = links.filter(canRevoke).length;
  const shownRevocable = useRef(revocable);
  useEffect(() => {
    const fewer = revocable < shownRevocable.current;
    shownRevocable.current = revocable;
    if (fewer && document.activeElement === document.body) heading.current?.focus();
  }, [revocable]);

  const create = async () => {
    if (createLink.isPending) return;
    createLink.reset();
    setLocalError(null);
    let expiresAt: string | null = null;
    if (expiryPick === 'custom') {
      const result = pickedExpiry(customDate);
      if ('error' in result) {
        setLocalError(result.error);
        return;
      }
      expiresAt = result.instant;
    } else if (expiryPick !== 'none') {
      expiresAt = presetExpiry(Number(expiryPick));
    }
    try {
      const created = await createLink.mutateAsync({
        assetId,
        body: { role: effectiveRole, audience, expiresAt },
      });
      setCreatedUrl(`${window.location.origin}${created.url}`);
      setCopyStatus(null);
      // The answer is the only place the address appears; drop the mutation's copy of it.
      createLink.reset();
    } catch {
      // The refusal shows under the form; what was picked stays picked.
    }
  };

  const copyCreated = async () => {
    if (!createdUrl) return;
    try {
      if (!navigator.clipboard) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(createdUrl);
      setCopyStatus('Link copied.');
    } catch {
      linkFieldRef.current?.select();
      setCopyStatus('Copy the link by hand.');
    }
  };

  const shownError =
    localError ?? (createLink.error ? formatMutationError(createLink.error) : null);

  return (
    <section aria-label="Share links" className="space-y-2">
      <span ref={heading} tabIndex={-1} className="text-xs font-medium text-foreground block outline-none">
        Share links
      </span>
      {links.length === 0 ? (
        <p className="rounded-lg border border-border bg-muted/25 px-3 py-2 text-xs text-muted-foreground">
          No share links yet.
        </p>
      ) : (
        <div className="rounded-lg border border-border divide-y divide-border">
          {links.map((link) => (
            <LinkRow
              key={link.id}
              assetId={assetId}
              link={link}
              ceiling={ceiling}
              orgName={orgName}
              creatorName={nameOf(link.createdBy)}
            />
          ))}
        </div>
      )}

      <div className="space-y-2 pt-1">
        <span className="text-xs font-medium text-foreground block">Create a link</span>
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={effectiveRole}
            disabled={createLink.isPending}
            onValueChange={setRole}
            options={shareRoleOptions(ceiling)}
            aria-label="Role for new link"
            className="w-32 shrink-0"
          />
          <Select
            value={audience}
            disabled={createLink.isPending}
            onValueChange={setAudience}
            options={[
              { value: 'members', label: audienceLabel('members', orgName) },
              {
                value: 'members_and_guests',
                label: audienceLabel('members_and_guests', orgName),
              },
            ]}
            aria-label="Who can open a new link"
            className="min-w-44 max-w-full"
          />
          <Select
            value={expiryPick}
            disabled={createLink.isPending}
            onValueChange={setExpiryPick}
            options={[
              { value: 'none', label: 'No expiry' },
              { value: '7', label: '7 days' },
              { value: '30', label: '30 days' },
              { value: '90', label: '90 days' },
              { value: 'custom', label: 'Pick a date' },
            ]}
            aria-label="Expiry for new link"
            className="w-36 shrink-0"
          />
          {expiryPick === 'custom' && (
            <input
              type="date"
              value={customDate}
              {...expiryDateRange()}
              onChange={(e) => setCustomDate(e.target.value)}
              aria-label="Expiry date for new link"
              className="h-9 rounded-md border border-input bg-background px-2 text-sm text-foreground focus:outline-none focus:border-primary"
            />
          )}
          <Button
            type="button"
            size="md"
            disabled={createLink.isPending}
            onClick={() => void create()}
          >
            Create link
          </Button>
        </div>
        {createLink.isPending && (
          <p role="status" className="text-[11px] text-muted-foreground">
            Saving…
          </p>
        )}
        {shownError && (
          <p role="alert" className="text-xs text-destructive font-medium">
            {shownError}
          </p>
        )}
      </div>

      {createdUrl && (
        <div className="rounded-lg border border-border bg-muted/25 px-3 py-2.5 space-y-2">
          <label htmlFor="share-new-link" className="text-xs font-medium text-foreground block">
            Your new link
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <input
              id="share-new-link"
              ref={linkFieldRef}
              type="text"
              readOnly
              value={createdUrl}
              aria-label="Your new link"
              className="flex-1 min-w-0 h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:border-primary"
            />
            <Button type="button" variant="outline" size="md" onClick={() => void copyCreated()}>
              Copy
            </Button>
          </div>
          <p className="text-[11px] text-muted-foreground">
            Copy this link now. It can&apos;t be shown again.
          </p>
          {copyStatus && (
            <p role="status" className="text-[11px] text-foreground">
              {copyStatus}
            </p>
          )}
        </div>
      )}
    </section>
  );
};
