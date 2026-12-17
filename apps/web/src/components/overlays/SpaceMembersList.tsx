import React, { useMemo, useState } from 'react';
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
import { spacePeopleCandidates } from './spacePeople';

const ROLE_OPTIONS: SelectOption<string>[] = [
  { value: 'manager', label: 'Manager' },
  { value: 'member', label: 'Member' },
];

/** Initials for a member row whose person is not in the context list; the row still names them. */
const InitialsAvatar: React.FC<{ name: string }> = ({ name }) => (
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
 * The explicit members of one Space, changed one row at a time: a role pick or a remove runs
 * its own request with its own pending state, never as part of the settings Save. Who may hold
 * a row, and who is refused, is the server's rule — a refusal shows under its row.
 */
export const SpaceMembersList: React.FC<{ spaceId: string }> = ({ spaceId }) => {
  const { currentUser, users } = useAchilles();
  const { canAccess } = useAccess();
  const membersQuery = useSpaceMembers(spaceId);
  const directoryQuery = useDirectory({ enabled: canAccess('contacts') });
  const setMember = useSetSpaceMember();
  const removeMember = useRemoveSpaceMember();

  const [search, setSearch] = useState('');
  const [addRoles, setAddRoles] = useState<Record<string, string>>({});

  const members = membersQuery.data ?? [];
  const people = useMemo(
    () => spacePeopleCandidates(directoryQuery.data, users),
    [directoryQuery.data, users]
  );
  const usersById = useMemo(() => new Map(users.map((u) => [u.id, u])), [users]);

  const memberIds = useMemo(() => new Set(members.map((m) => m.userId)), [members]);
  const candidates = useMemo(() => {
    const q = search.trim().toLowerCase();
    return people.filter(
      (p) =>
        !memberIds.has(p.id) &&
        (!q || p.name.toLowerCase().includes(q) || p.role.toLowerCase().includes(q))
    );
  }, [people, memberIds, search]);

  const rowPending = (userId: string) =>
    (setMember.isPending && setMember.variables?.userId === userId) ||
    (removeMember.isPending && removeMember.variables?.userId === userId);

  const rowError = (userId: string): string | null => {
    if (setMember.isError && setMember.variables?.userId === userId) {
      return formatMutationError(setMember.error);
    }
    if (removeMember.isError && removeMember.variables?.userId === userId) {
      return formatMutationError(removeMember.error);
    }
    return null;
  };

  const renderPerson = (profile: UserProfile | undefined, name: string) =>
    profile ? (
      <UserAvatar user={profile} size="xs" showPresence />
    ) : (
      <InitialsAvatar name={name} />
    );

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">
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
              {members.map((member) => {
                const pending = rowPending(member.userId);
                const error = rowError(member.userId);
                const isYou = member.userId === currentUser.id;
                return (
                  <div key={member.userId} className="px-3 py-2 space-y-1.5">
                    <div className="flex items-center gap-2.5">
                      {renderPerson(usersById.get(member.userId), member.displayName)}
                      <div className="min-w-0 flex-1">
                        <span className="text-xs font-medium text-foreground truncate block">
                          {member.displayName}
                          {isYou ? ' (You)' : ''}
                        </span>
                      </div>
                      <Select
                        value={member.role}
                        disabled={pending}
                        onValueChange={(role) =>
                          setMember.mutate({ spaceId, userId: member.userId, body: { role } })
                        }
                        options={ROLE_OPTIONS}
                        aria-label={`Role for ${member.displayName}`}
                        className="w-28 shrink-0"
                        size="sm"
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={pending}
                        onClick={() => removeMember.mutate({ spaceId, userId: member.userId })}
                      >
                        Remove
                      </Button>
                    </div>
                    {pending && (
                      <p role="status" className="text-[11px] text-muted-foreground pl-9">
                        Saving…
                      </p>
                    )}
                    {error && (
                      <p role="alert" className="text-xs text-destructive font-medium pl-9">
                        {error}
                      </p>
                    )}
                  </div>
                );
              })}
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
              {candidates.length === 0 ? (
                <p className="px-3 py-2 text-xs text-muted-foreground">No one else to add.</p>
              ) : (
                candidates.map((person) => {
                  const pending = rowPending(person.id);
                  const error = rowError(person.id);
                  const role = addRoles[person.id] ?? 'member';
                  return (
                    <div key={person.id} className="px-3 py-2 space-y-1.5">
                      <div className="flex items-center gap-2.5">
                        {renderPerson(usersById.get(person.id) ?? person, person.name)}
                        <div className="min-w-0 flex-1">
                          <span className="text-xs font-medium text-foreground truncate block">
                            {person.name}
                            {person.id === currentUser.id ? ' (You)' : ''}
                          </span>
                          <span className="text-[11px] text-muted-foreground truncate block">
                            {person.role}
                          </span>
                        </div>
                        <Select
                          value={role}
                          disabled={pending}
                          onValueChange={(next) =>
                            setAddRoles((prev) => ({ ...prev, [person.id]: next }))
                          }
                          options={ROLE_OPTIONS}
                          aria-label={`Role for ${person.name}`}
                          className="w-28 shrink-0"
                          size="sm"
                        />
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={pending}
                          onClick={() =>
                            setMember.mutate({ spaceId, userId: person.id, body: { role } })
                          }
                        >
                          Add
                        </Button>
                      </div>
                      {pending && (
                        <p role="status" className="text-[11px] text-muted-foreground pl-9">
                          Saving…
                        </p>
                      )}
                      {error && (
                        <p role="alert" className="text-xs text-destructive font-medium pl-9">
                          {error}
                        </p>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
};
