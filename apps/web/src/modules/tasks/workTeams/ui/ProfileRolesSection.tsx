import { useAccess } from '../../../../api/AccessProvider';
import { PersonRoles } from '../../serverWork/PersonRoles';
import React, { useMemo } from 'react';
import { useAchilles } from '../../../../store/AchillesContext';
import { useWorkTeams } from '../useWorkTeams';
import type { ContextKey } from '../contract';
import { ProfileRoleRow, ProfileRoles } from './ProfileRoleRow';
import { openRoster } from './WorkTeamBits';

interface RoleRow {
  contextKey: ContextKey;
  contextName: string;
  teamId?: string;
  teamName: string;
  role: string;
}

/** All visible team and direct roles of a person across products and projects, each linking back to its roster. */
export const ProfileRolesSection: React.FC<{ userId: string }> = ({ userId }) => {
  const access = useAccess();
  const { currentUser } = useAchilles();
  if (!access.canAccess('contacts') || currentUser.orgRole === 'guest') return null;
  if (access.route('tasks') === 'api') return <PersonRoles userId={userId} />;
  return <DemoRoles userId={userId} />;
};

function DemoRoles({ userId }: { userId: string }) {
  const { teams: directoryTeams } = useAchilles();
  const workTeams = useWorkTeams();
  const rows = useMemo<RoleRow[]>(() => {
    if (!workTeams.enabled) return [];
    const teamById = new Map(directoryTeams.map((team) => [team.id, team] as const));
    const contextByKey = new Map(workTeams.contexts.map((context) => [context.key, context] as const));
    const out: RoleRow[] = [];
    for (const link of workTeams.links) {
      const role = link.roles[userId];
      if (!role) continue;
      const context = contextByKey.get(link.context);
      const team = teamById.get(link.teamId);
      if (!context || !team) continue;
      out.push({
        contextKey: link.context,
        contextName: context.name,
        teamId: team.id,
        teamName: team.name,
        role,
      });
    }
    for (const contributor of workTeams.contributors) {
      if (contributor.userId !== userId) continue;
      const context = contextByKey.get(contributor.context);
      if (!context) continue;
      out.push({
        contextKey: contributor.context,
        contextName: context.name,
        teamName: 'Individual',
        role: contributor.role,
      });
    }
    return out;
  }, [workTeams.enabled, workTeams.links, workTeams.contributors, workTeams.contexts, directoryTeams, userId]);

  if (rows.length === 0) return null;

  return (
    <ProfileRoles>
      {rows.map((row) => {
        const teamId = row.teamId;
        return (
          <ProfileRoleRow
            key={`${row.contextKey}:${teamId ?? 'individual'}:${userId}`}
            contextKey={row.contextKey}
            contextName={row.contextName}
            onOpenRoster={() => openRoster(workTeams, row.contextKey)}
            team={teamId ? { name: row.teamName, onOpen: () => workTeams.navigate({ kind: 'team', teamId, tab: 'members' }) } : undefined}
            role={row.role}
          />
        );
      })}
    </ProfileRoles>
  );
}
