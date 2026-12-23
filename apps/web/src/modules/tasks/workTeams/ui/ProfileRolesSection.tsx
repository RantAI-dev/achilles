import { useAccess } from '../../../../api/AccessProvider';
import { PersonRoles } from '../../serverWork/PersonRoles';
import React, { useMemo } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { useAchilles } from '../../../../store/AchillesContext';
import { useWorkTeams } from '../useWorkTeams';
import type { ContextKey, WorkContext } from '../contract';
import { ContextGlyph, openRoster } from './WorkTeamBits';

interface RoleRow {
  kind: 'team' | 'individual';
  contextKey: ContextKey;
  contextName: string;
  teamId?: string;
  teamName: string;
  role: string;
  context: WorkContext;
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
        kind: 'team',
        contextKey: link.context,
        contextName: context.name,
        teamId: team.id,
        teamName: team.name,
        role,
        context,
      });
    }
    for (const contributor of workTeams.contributors) {
      if (contributor.userId !== userId) continue;
      const context = contextByKey.get(contributor.context);
      if (!context) continue;
      out.push({
        kind: 'individual',
        contextKey: contributor.context,
        contextName: context.name,
        teamName: 'Individual',
        role: contributor.role,
        context,
      });
    }
    return out;
  }, [workTeams.enabled, workTeams.links, workTeams.contributors, workTeams.contexts, directoryTeams, userId]);

  if (rows.length === 0) return null;

  return (
    <section className="mt-6" aria-label="Roles across Achilles">
      <h3 className="mb-2 text-xs font-medium text-fg-3">Roles across Achilles</h3>
      <div className="space-y-0.5">
        {rows.map((row) => (
          <div
            key={`${row.contextKey}:${row.teamId ?? 'individual'}:${userId}`}
            className="group flex min-h-9 flex-wrap items-center gap-x-1.5 gap-y-1 rounded-lg px-2 py-1.5 text-xs transition-colors duration-150 hover:bg-hover"
          >
            <button
              type="button"
              onClick={() => openRoster(workTeams, row.contextKey)}
              aria-label={`Open ${row.contextName} roster`}
              className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md text-left font-medium text-foreground transition-colors duration-150 hover:text-primary cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <ContextGlyph context={row.context} className="h-5 w-5 rounded-md" />
              <span className="truncate">{row.contextName}</span>
              <ArrowUpRight className="h-3 w-3 shrink-0 text-fg-3" aria-hidden="true" />
            </button>
            <span className="text-fg-3" aria-hidden="true">
              ·
            </span>
            {row.kind === 'team' && row.teamId ? (
              <button
                type="button"
                onClick={() => {
                  if (row.teamId) workTeams.navigate({ kind: 'team', teamId: row.teamId, tab: 'members' });
                }}
                className="min-w-0 truncate rounded-md text-left text-fg-2 underline decoration-transparent underline-offset-2 transition-colors duration-150 hover:text-foreground hover:decoration-current cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                {row.teamName}
              </button>
            ) : (
              <span className="text-fg-2">Individual</span>
            )}
            <span className="min-w-0 break-words text-fg-3">{row.role}</span>
          </div>
        ))}
      </div>
    </section>
  );
};
