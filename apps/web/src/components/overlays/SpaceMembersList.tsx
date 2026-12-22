import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { formatMutationError } from '../../api/errors';
import { useDirectory } from '../../api/queries/useContacts';
import {
  useRemoveSpaceMember,
  useSetSpaceMember,
  useSpaceMembers,
} from '../../api/queries/useWorkspaceSpaces';
import { useAchilles } from '../../store/AchillesContext';
import type { UserProfile } from '../../types/achilles';
import { Button } from '../ui/button';
import { Select, type SelectOption } from '../ui/select';
import { UserAvatar } from '../ui/UserAvatar';
import { InitialsAvatar, RowRequestStatus } from './memberRowParts';
import { RemainingDirectGrantsDialog, type RemainingGrantsTarget } from './RemainingDirectGrantsDialog';
import { spacePeopleCandidates } from './spacePeople';

const ROLE_OPTIONS: SelectOption<string>[] = [
  { value: 'manager', label: 'Manager' },
  { value: 'member', label: 'Member' },
];

interface MemberRowProps {
  spaceId: string;
  userId: string;
  name: string;
  subtitle?: string;
  profile: UserProfile | undefined;
  isYou: boolean;
  /** The role this person holds now; undefined for someone who can still be added. */
  memberRole?: string;
  /** Filtered out: the row stays mounted, so a request that runs or failed is not lost. */
  hidden?: boolean;
  /** After this row's member was removed by someone else, offer the remaining-grants cleanup. */
  onRemovedByOther?: (target: RemainingGrantsTarget) => void;
  spaceName?: string;
}

/** One person. Each row owns its requests, so two rows can run or fail side by side. */
const MemberRow: React.FC<MemberRowProps> = ({
  spaceId,
  userId,
  name,
  subtitle,
  profile,
  isYou,
  memberRole,
  hidden,
  onRemovedByOther,
  spaceName,
}) => {
  const setMember = useSetSpaceMember();
  const removeMember = useRemoveSpaceMember();
  const [addRole, setAddRole] = useState('member');

  const isMember = memberRole !== undefined;
  const pending = setMember.isPending || removeMember.isPending;
  const error = setMember.error ?? removeMember.error;
  const save = (role: string) => {
    removeMember.reset();
    setMember.mutate({ spaceId, userId, body: { role } });
  };
  const remove = () => {
    setMember.reset();
    // Awaited here, not a mutate() callback: the removal's own invalidation refetches the
    // member list and unmounts this row, and a callback owned by an unmounted row may
    // never fire. The continuation runs either way and opens the dialog from the parent.
    // Leaving yourself never opens it: you no longer manage the Space.
    void (async () => {
      try {
        await removeMember.mutateAsync({ spaceId, userId });
      } catch {
        return;
      }
      if (!isYou) {
        onRemovedByOther?.({
          spaceId,
          spaceName: spaceName ?? 'this Space',
          userId,
          displayName: name,
        });
      }
    })();
  };

  return (
    <div hidden={hidden} className="px-3 py-2 space-y-1.5">
      <div className="flex items-center gap-2.5">
        {profile ? (
          <UserAvatar user={profile} size="xs" showPresence />
        ) : (
          <InitialsAvatar name={name} />
        )}
        <div className="min-w-0 flex-1">
          <span className="text-xs font-medium text-foreground truncate block">
            {name}
            {isYou ? ' (You)' : ''}
          </span>
          {subtitle && (
            <span className="text-[11px] text-muted-foreground truncate block">{subtitle}</span>
          )}
        </div>
        <Select
          value={memberRole ?? addRole}
          disabled={pending}
          onValueChange={isMember ? save : setAddRole}
          options={ROLE_OPTIONS}
          aria-label={`Role for ${name}`}
          className="w-28 shrink-0"
          size="sm"
        />
        <Button
          type="button"
          variant={isMember ? 'ghost' : 'outline'}
          size="sm"
          disabled={pending}
          onClick={isMember ? remove : () => save(addRole)}
          aria-label={`${isMember ? 'Remove' : 'Add'} ${name}`}
        >
          {isMember ? 'Remove' : 'Add'}
        </Button>
      </div>
      <RowRequestStatus pending={pending} error={error} />
    </div>
  );
};

/**
 * The explicit members of one Space, changed one row at a time: a role pick or a remove runs
 * its own request with its own pending state, never as part of the settings Save. Who may hold
 * a row, and who is refused, is the server's rule — a refusal shows under its row.
 */
export const SpaceMembersList: React.FC<{ spaceId: string; spaceName?: string }> = ({
  spaceId,
  spaceName,
}) => {
  const { currentUser, users } = useAchilles();
  const { canAccess } = useAccess();
  const membersQuery = useSpaceMembers(spaceId);
  const directoryQuery = useDirectory({ enabled: canAccess('contacts') });
  const [search, setSearch] = useState('');
  // Pending cleanups accumulate: a second removal before the first list answered must
  // not replace (and lose) the first person.
  const [grantsTargets, setGrantsTargets] = useState<RemainingGrantsTarget[]>([]);
  const addGrantsTarget = (target: RemainingGrantsTarget) => {
    setGrantsTargets((prev) =>
      prev.some((t) => t.spaceId === target.spaceId && t.userId === target.userId) ? prev : [...prev, target],
    );
  };

  const members = membersQuery.data ?? [];
  const people = useMemo(
    () => spacePeopleCandidates(directoryQuery.data, users),
    [directoryQuery.data, users]
  );
  const usersById = useMemo(() => new Map(users.map((u) => [u.id, u])), [users]);

  const memberIds = useMemo(() => new Set(members.map((m) => m.userId)), [members]);
  const candidates = people.filter((p) => !memberIds.has(p.id));
  // An added or removed person's row moves to the other list, and the button that was used goes with it.
  const heading = useRef<HTMLSpanElement>(null);
  const shown = useRef(memberIds);
  useEffect(() => {
    if (shown.current === memberIds) return;
    shown.current = memberIds;
    if (document.activeElement === document.body) heading.current?.focus();
  }, [memberIds]);
  const q = search.trim().toLowerCase();
  const matches = (p: UserProfile) =>
    !q || p.name.toLowerCase().includes(q) || p.role.toLowerCase().includes(q);

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span ref={heading} tabIndex={-1} className="text-xs font-medium text-foreground outline-none">
          Members{membersQuery.isSuccess ? ` (${members.length})` : ''}
        </span>
        <span className="text-[11px] text-muted-foreground">Managers can manage this Space</span>
      </div>

      {membersQuery.isPending ? (
        <p role="status" className="text-xs text-muted-foreground">
          Loading members…
        </p>
      ) : membersQuery.isError ? (
        <div className="space-y-1">
          <p role="alert" className="text-xs text-destructive font-medium">
            {formatMutationError(membersQuery.error)}
          </p>
          <button
            type="button"
            onClick={() => void membersQuery.refetch()}
            className="text-xs font-medium text-primary hover:underline cursor-pointer"
          >
            Try again
          </button>
        </div>
      ) : (
        <>
          {members.length === 0 ? (
            <p className="rounded-lg border border-border bg-muted/25 px-3 py-2 text-xs text-muted-foreground">
              No explicit members. Access follows this Space&rsquo;s visibility.
            </p>
          ) : (
            <div className="rounded-lg border border-border divide-y divide-border">
              {members.map((member) => (
                <MemberRow
                  key={member.userId}
                  spaceId={spaceId}
                  userId={member.userId}
                  name={member.displayName}
                  profile={usersById.get(member.userId)}
                  isYou={member.userId === currentUser.id}
                  memberRole={member.role}
                  spaceName={spaceName}
                  onRemovedByOther={addGrantsTarget}
                />
              ))}
            </div>
          )}

          <div className="space-y-2 pt-1">
            <span className="text-xs font-medium text-foreground block">Add a member</span>
            <div className="relative">
              <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter people..."
                aria-label="Filter people to add"
                className="w-full h-8 rounded-md border border-input bg-background pl-8 pr-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
              />
            </div>
            <div className="rounded-lg border border-border divide-y divide-border max-h-44 overflow-y-auto">
              {!candidates.some(matches) && (
                <p className="px-3 py-2 text-xs text-muted-foreground">No one else to add.</p>
              )}
              {candidates.map((person) => (
                <MemberRow
                  key={person.id}
                  spaceId={spaceId}
                  userId={person.id}
                  name={person.name}
                  subtitle={person.role}
                  profile={usersById.get(person.id) ?? person}
                  isYou={person.id === currentUser.id}
                  hidden={!matches(person)}
                />
              ))}
            </div>
          </div>
        </>
      )}
      <RemainingDirectGrantsDialog
        open={grantsTargets.length > 0}
        targets={grantsTargets}
        onOpenChange={(next) => {
          if (!next) setGrantsTargets([]);
        }}
      />
    </div>
  );
};
