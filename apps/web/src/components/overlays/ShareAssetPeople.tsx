import React, { useEffect, useMemo, useRef, useState } from 'react';
import { MessagesSquare } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import type { AssetGrantResponse } from '../../api/clients/workspace';
import { formatMutationError } from '../../api/errors';
import { useDirectory } from '../../api/queries/useContacts';
import { useUserGroups } from '../../api/queries/useUserGroups';
import {
  useCreateGrant,
  useRemoveGrant,
  useUpdateGrant,
} from '../../api/queries/useWorkspaceGrants';
import { useAchilles } from '../../store/AchillesContext';
import type { UserProfile } from '../../types/achilles';
import { Button } from '../ui/button';
import { Select } from '../ui/select';
import { Switch } from '../ui/switch';
import { UserAvatar } from '../ui/UserAvatar';
import { InitialsAvatar, RowRequestStatus } from './memberRowParts';
import { ShareSubjectField, type SubjectSuggestion } from './ShareSubjectField';
import { spacePeopleCandidates } from './spacePeople';
import {
  clampShareRole,
  isAboveCeiling,
  shareCeiling,
  shareRoleLabel,
  shareRoleOptions,
  type ShareRole,
} from './shareRoles';

type Picked =
  | { kind: 'person'; email: string; label: string }
  | { kind: 'group'; groupId: string; label: string };

/** A subject with no display name still gets a usable row: the email, or a plain fallback. */
function subjectName(grant: AssetGrantResponse): string {
  const subject = grant.subject;
  // A chat is named only to a reader who is in it, and a direct message has no name.
  if (subject.type === 'conversation') {
    return `Everyone in ${subject.displayName?.trim() || 'a chat'}`;
  }
  if (subject.displayName?.trim()) return subject.displayName.trim();
  if (subject.email) return subject.email;
  return subject.type === 'group' ? 'Group' : 'Person no longer listed';
}

const Mark: React.FC<{ children: string }> = ({ children }) => (
  <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground shrink-0">
    {children}
  </span>
);

interface GrantRowProps {
  assetId: string;
  assetTitle: string;
  /** The file sits in a Space the caller can see. */
  inSpace: boolean;
  grant: AssetGrantResponse;
  ceiling: ShareRole;
  currentUserId: string;
  peopleById: Map<string, UserProfile>;
  /** The caller's own grant went: the dialog closes (the caller left this file). */
  onLeft: () => void;
}

/**
 * One grant. The row owns its requests, as a Space member row does: changing the role or
 * removing runs here alone, and a refusal shows under this row. The caller's own grant is
 * Leave, never a role change (the server refuses changing your own grant).
 */
const GrantRow: React.FC<GrantRowProps> = ({
  assetId,
  assetTitle,
  inSpace,
  grant,
  ceiling,
  currentUserId,
  peopleById,
  onLeft,
}) => {
  const updateGrant = useUpdateGrant();
  const removeGrant = useRemoveGrant();
  const [confirmingLeave, setConfirmingLeave] = useState(false);
  const leaveButton = useRef<HTMLButtonElement>(null);

  const name = subjectName(grant);
  const isChat = grant.subject.type === 'conversation';
  const isOwn = grant.subject.type === 'user' && grant.subject.id === currentUserId;
  const aboveCeiling = isAboveCeiling(grant.role, ceiling);
  const pending = updateGrant.isPending || removeGrant.isPending;
  const error = updateGrant.error ?? removeGrant.error;
  const profile = peopleById.get(grant.subject.id);

  const changeRole = (role: ShareRole) => {
    removeGrant.reset();
    updateGrant.mutate({ assetId, grantId: grant.id, body: { role } });
  };
  const remove = () => {
    updateGrant.reset();
    removeGrant.mutate(
      { assetId, grantId: grant.id, leaving: isOwn },
      { onSuccess: () => isOwn && onLeft() }
    );
  };

  return (
    <div className="px-3 py-2 space-y-1.5">
      <div className="flex flex-wrap items-center gap-2.5">
        {isChat ? (
          <span
            aria-hidden="true"
            className="h-6 w-6 rounded-full bg-muted text-muted-foreground flex items-center justify-center shrink-0"
          >
            <MessagesSquare className="h-3.5 w-3.5" />
          </span>
        ) : profile ? (
          <UserAvatar user={profile} size="xs" showPresence />
        ) : (
          <InitialsAvatar name={name} />
        )}
        {/* A chat row says who it lets in, so it wraps in full; on a narrow screen its controls move below. */}
        <div className={isChat ? 'min-w-40 flex-1' : 'min-w-0 flex-1'}>
          <span className="flex flex-wrap items-center gap-1.5">
            <span className={`text-xs font-medium text-foreground ${isChat ? 'min-w-0 break-words' : 'truncate'}`}>
              {name}
            </span>
            {isChat && <Mark>Chat</Mark>}
            {grant.subject.type === 'guest' && <Mark>Guest</Mark>}
            {grant.subject.type === 'group' && <Mark>Group</Mark>}
          </span>
          {isChat && (
            <span className="text-[11px] text-muted-foreground block">
              Includes people who join later. Guests and other organizations are not included.
            </span>
          )}
          {grant.subject.email && grant.subject.email !== name && (
            <span className="text-[11px] text-muted-foreground truncate block">
              {grant.subject.email}
            </span>
          )}
        </div>
        {isOwn || aboveCeiling ? (
          <span className="text-xs text-muted-foreground shrink-0">
            {shareRoleLabel(grant.role)}
          </span>
        ) : (
          <Select
            value={grant.role as ShareRole}
            disabled={pending}
            onValueChange={changeRole}
            options={shareRoleOptions(ceiling)}
            aria-label={`Role for ${name}`}
            className="w-28 shrink-0"
            size="sm"
          />
        )}
        {isOwn ? (
          <Button
            ref={leaveButton}
            type="button"
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() => setConfirmingLeave(true)}
            aria-label={`Leave ${assetTitle}`}
          >
            Leave
          </Button>
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={pending}
            onClick={remove}
            aria-label={`Remove ${name}`}
          >
            Remove
          </Button>
        )}
      </div>
      {isOwn && confirmingLeave && (
        <div className="pl-9 space-y-1.5">
          <p className="text-xs text-foreground">
            Leave this file? You can open it again only if {inSpace ? 'its Space, ' : ''}a group or chat you
            are in or a share link lets you.
          </p>
          <div className="flex gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pending}
              onClick={remove}
            >
              Yes, leave
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={pending}
              onClick={() => {
                setConfirmingLeave(false);
                leaveButton.current?.focus();
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}
      <RowRequestStatus pending={pending} error={error} />
    </div>
  );
};

interface ShareAssetPeopleProps {
  assetId: string;
  assetTitle: string;
  /** The file sits in a Space the caller can see. */
  inSpace: boolean;
  owner: { id: string; displayName: string };
  /** The sharer's fixed access role; what may be given comes from its ceiling. */
  accessRole: string;
  grants: AssetGrantResponse[];
  /** The caller's own grant went: the dialog closes. */
  onLeft: () => void;
}

/**
 * Who has access: the owner first (no controls), then every grant newest first. Below, one
 * field adds one person or group at a time: it suggests from the directory and the groups,
 * and also takes a full email address. People who need an account are told so plainly.
 */
export const ShareAssetPeople: React.FC<ShareAssetPeopleProps> = ({
  assetId,
  assetTitle,
  inSpace,
  owner,
  accessRole,
  grants,
  onLeft,
}) => {
  const { currentUser, users } = useAchilles();
  const { canAccess } = useAccess();
  const directoryQuery = useDirectory({ enabled: canAccess('contacts') });
  const groupsQuery = useUserGroups({ enabled: canAccess('contacts.groups') });
  const createGrant = useCreateGrant();

  const ceiling = shareCeiling(accessRole);
  const [text, setText] = useState('');
  const [picked, setPicked] = useState<Picked | null>(null);
  const [role, setRole] = useState<ShareRole>('commenter');
  const [notify, setNotify] = useState(true);
  const [localError, setLocalError] = useState<string | null>(null);
  const effectiveRole = clampShareRole(role, ceiling);

  const people = useMemo(
    () => spacePeopleCandidates(directoryQuery.data, users),
    [directoryQuery.data, users]
  );
  const peopleById = useMemo(() => {
    const map = new Map(users.map((u) => [u.id, u]));
    for (const person of people) map.set(person.id, person);
    return map;
  }, [users, people]);

  const grantedPeople = useMemo(
    () =>
      new Set(
        grants.filter((g) => g.subject.type !== 'group').map((g) => g.subject.id)
      ),
    [grants]
  );
  const grantedEmails = useMemo(
    () =>
      new Set(
        grants
          .map((g) => g.subject.email?.toLowerCase())
          .filter((e): e is string => Boolean(e))
      ),
    [grants]
  );
  const grantedGroups = useMemo(
    () => new Set(grants.filter((g) => g.subject.type === 'group').map((g) => g.subject.id)),
    [grants]
  );

  const q = text.trim().toLowerCase();
  const matchesPerson = (p: UserProfile) =>
    !q || p.name.toLowerCase().includes(q) || p.email.toLowerCase().includes(q);
  const candidates = people.filter(
    (p) =>
      p.id !== owner.id &&
      // The server refuses a grant to oneself.
      p.id !== currentUser.id &&
      !grantedPeople.has(p.id) &&
      !grantedEmails.has(p.email.toLowerCase()) &&
      matchesPerson(p)
  );
  const groups = (groupsQuery.data ?? []).filter(
    (g) =>
      !grantedGroups.has(g.id) &&
      (!q || g.name.toLowerCase().includes(q) || g.handle.toLowerCase().includes(q))
  );

  // A removed row takes its button with it; focus returns to the heading, as in Space members.
  const heading = useRef<HTMLSpanElement>(null);
  const grantKey = grants.map((g) => g.id).join(',');
  const shownGrants = useRef(grantKey);
  useEffect(() => {
    if (shownGrants.current === grantKey) return;
    shownGrants.current = grantKey;
    if (document.activeElement === document.body) heading.current?.focus();
  }, [grantKey]);

  const submit = () => {
    if (createGrant.isPending) return;
    createGrant.reset();
    setLocalError(null);
    const body =
      picked?.kind === 'group'
        ? { groupId: picked.groupId, role: effectiveRole, notify }
        : { email: picked?.kind === 'person' ? picked.email : text.trim(), role: effectiveRole, notify };
    if (body.email !== undefined && !body.email.includes('@')) {
      setLocalError('Enter an email address, or pick a person or group from the list.');
      return;
    }
    createGrant.mutate(
      { assetId, body },
      {
        onSuccess: () => {
          setText('');
          setPicked(null);
        },
      }
    );
  };

  const createError = localError ?? (createGrant.error ? formatMutationError(createGrant.error) : null);
  const ownerProfile = peopleById.get(owner.id);
  const suggestions: SubjectSuggestion[] =
    picked || !q
      ? []
      : [
          ...candidates.map((person) => ({
            key: person.id,
            label: person.name,
            detail: person.email,
            onPick: () => {
              setPicked({ kind: 'person', email: person.email, label: person.name });
              setText(person.name);
            },
          })),
          ...groups.map((group) => ({
            key: group.id,
            label: group.name,
            detail: 'Group',
            onPick: () => {
              setPicked({ kind: 'group', groupId: group.id, label: group.name });
              setText(group.name);
            },
          })),
        ];

  return (
    <section aria-label="People with access" className="space-y-2">
      <span ref={heading} tabIndex={-1} className="text-xs font-medium text-foreground block outline-none">
        People with access
      </span>
      <div className="rounded-lg border border-border divide-y divide-border">
        <div className="px-3 py-2 flex items-center gap-2.5">
          {ownerProfile ? (
            <UserAvatar user={ownerProfile} size="xs" showPresence />
          ) : (
            <InitialsAvatar name={owner.displayName} />
          )}
          <div className="min-w-0 flex-1">
            <span className="text-xs font-medium text-foreground truncate block">
              {owner.displayName}
            </span>
            <span className="text-[11px] text-muted-foreground block">
              {owner.id === currentUser.id ? 'Owner (You)' : 'Owner'}
            </span>
          </div>
        </div>
        {grants.map((grant) => (
          <GrantRow
            key={grant.id}
            assetId={assetId}
            assetTitle={assetTitle}
            inSpace={inSpace}
            grant={grant}
            ceiling={ceiling}
            currentUserId={currentUser.id}
            peopleById={peopleById}
            onLeft={onLeft}
          />
        ))}
      </div>

      <div className="space-y-2 pt-1">
        <label htmlFor="share-add-person" className="text-xs font-medium text-foreground block">
          Add people
        </label>
        <ShareSubjectField
          text={text}
          onTextChange={(next) => {
            setText(next);
            if (picked && next !== picked.label) setPicked(null);
          }}
          suggestions={suggestions}
          onSubmit={submit}
        />
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={effectiveRole}
            disabled={createGrant.isPending}
            onValueChange={setRole}
            options={shareRoleOptions(ceiling)}
            aria-label="Role for new access"
            className="w-32 shrink-0"
          />
          <span className="inline-flex items-center gap-2">
            <Switch
              checked={notify}
              onCheckedChange={setNotify}
              aria-label="Notify"
            />
            <span className="text-xs text-foreground">Notify</span>
          </span>
          <Button
            type="button"
            size="md"
            disabled={createGrant.isPending}
            onClick={submit}
            aria-label="Add person or group"
          >
            Add
          </Button>
        </div>
        {createGrant.isPending && (
          <p role="status" className="text-[11px] text-muted-foreground">
            Saving…
          </p>
        )}
        {createError && (
          <p role="alert" className="text-xs text-destructive font-medium">
            {createError}
          </p>
        )}
        <p className="text-[11px] text-muted-foreground">
          People need an account here before they can be added.
        </p>
      </div>
    </section>
  );
};
