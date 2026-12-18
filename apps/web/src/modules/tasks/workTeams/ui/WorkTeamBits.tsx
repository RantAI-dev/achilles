import React, { useCallback } from 'react';
import { Box, FolderKanban, UsersRound } from 'lucide-react';
import { useAchilles } from '../../../../store/AchillesContext';
import { useContactsStore } from '../../../contacts/contactsStore';
import { teamMemberIds } from '../../../contacts/teamMembers';
import { PersonAvatar } from '../../../../components/profile/PersonAvatar';
import { cn } from '../../../../lib/cn';
import { toneClass, toneForSeed } from '../../../../lib/calendarTone';
import type { Team, UserProfile } from '../../../../types/achilles';
import type { ContextKey, WorkContext, WorkTeams } from '../contract';

export function eligibleTeamMembers(team: Team, users: readonly UserProfile[]): UserProfile[] {
  const byId = new Map(users.map((u) => [u.id, u]));
  return teamMemberIds(team)
    .map((id) => byId.get(id))
    .filter((u): u is UserProfile => Boolean(u && u.orgRole !== 'guest'))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function findUser(users: readonly UserProfile[], id: string): UserProfile | undefined {
  return users.find((u) => u.id === id);
}

export function useOpenPersonProfile() {
  const { setActiveModule, setContactsTab } = useAchilles();
  return useCallback(
    (userId: string) => {
      useContactsStore.setState({
        profileId: userId,
        selectedDepartmentId: null,
        selectedTeamId: null,
        teamsDirectory: false,
        chartOpen: false,
      });
      setContactsTab('org');
      setActiveModule('contacts');
    },
    [setActiveModule, setContactsTab]
  );
}

export function openRoster(workTeams: WorkTeams, key: ContextKey) {
  workTeams.setFocus(key);
  workTeams.navigate({ kind: 'roster', context: key });
}

export function openOpenWork(workTeams: WorkTeams, teamId: string, context: ContextKey) {
  // Set focus after navigating: the model drops a focus the team is not involved in when the team page opens.
  workTeams.navigate({ kind: 'team', teamId, tab: 'work', openOnly: true });
  workTeams.setFocus(context);
}

export function openPeopleTeamsDirectory(
  setActiveModule: (module: 'contacts') => void,
  setContactsTab: (tab: 'teams') => void
) {
  useContactsStore.setState({
    profileId: null,
    selectedDepartmentId: null,
    selectedTeamId: null,
    teamsDirectory: true,
    chartOpen: false,
  });
  setContactsTab('teams');
  setActiveModule('contacts');
}

export function contextName(contexts: readonly WorkContext[], key: ContextKey | null): string {
  if (!key) return 'All contexts';
  return contexts.find((c) => c.key === key)?.name ?? key.replace(/^(product|project):/, '');
}

export const ContextGlyph: React.FC<{ context: WorkContext | undefined; className?: string }> = ({ context, className }) => {
  const isProduct = context?.key.startsWith('product:') ?? false;
  const Icon = isProduct ? Box : FolderKanban;
  const tone = toneClass(isProduct ? 'purple' : 'blue');
  return (
    <span
      aria-hidden="true"
      className={cn(tone, 'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--ce-bg)] text-[var(--ce-text)]', className)}
    >
      <Icon className="h-4 w-4" />
    </span>
  );
};

export const TeamTile: React.FC<{ team: Team; className?: string }> = ({ team, className }) => (
  <span
    aria-hidden="true"
    className={cn(
      toneClass(toneForSeed(team.id)),
      'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--ce-bg)] text-[var(--ce-text)]',
      className
    )}
  >
    <UsersRound className="h-4 w-4" />
  </span>
);

export const AvatarStack: React.FC<{ ids: readonly string[]; users: readonly UserProfile[]; max?: number }> = ({ ids, users, max = 3 }) => {
  const visible = ids.slice(0, max);
  const byId = new Map(users.map((u) => [u.id, u]));
  return (
    <span className="inline-flex items-center" aria-hidden="true">
      {visible.map((id, i) => {
        const user = byId.get(id);
        if (!user) return null;
        return (
          <span key={id} className={cn('inline-flex rounded-full ring-2 ring-background', i > 0 && '-ml-1.5')}>
            <PersonAvatar userId={id} name={user.name} size="xs" />
          </span>
        );
      })}
    </span>
  );
};

export const InlineAlert: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className }) => (
  <p role="alert" className={cn('text-xs font-medium text-destructive', className)}>
    {children}
  </p>
);

export const MutedNote: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className }) => (
  <p className={cn('text-xs leading-relaxed text-fg-3', className)}>{children}</p>
);

export const PeopleDirectoryButton: React.FC<{
  onClick: () => void;
  className?: string;
}> = ({ onClick, className }) => (
  <button
    type="button"
    onClick={onClick}
    aria-label="People directory"
    className={cn(
      'inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-fg-2 transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-10',
      className
    )}
  >
    <UsersRound className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
    <span className="max-md:sr-only">People directory</span>
  </button>
);
