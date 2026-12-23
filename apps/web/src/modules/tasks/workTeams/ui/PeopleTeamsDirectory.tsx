import React, { useMemo, useState } from 'react';
import { ChevronRight, Pin, PinOff, Plus } from 'lucide-react';
import { useAchilles } from '../../../../store/AchillesContext';
import { canDeleteOrCreateTeam } from '../../../../lib/permissions';
import { Button } from '../../../../components/ui/button';
import { teamMemberIds } from '../../../contacts/teamMembers';
import type { Team } from '../../../../types/achilles';
import { CreateWorkTeamDialog } from './CreateWorkTeamDialog';
import { TeamTile } from '../TeamIcon';
import { useWorkTeams } from '../useWorkTeams';

export function teamMatchesQuery(team: Team, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return team.name.toLowerCase().includes(q) || team.handle.toLowerCase().includes(q);
}

/**
 * People → Teams: the full People directory of teams with its context counts and personal pins.
 * A team name opens the team's work page; the context count opens its linked products and projects.
 */
export const PeopleTeamsDirectory: React.FC<{ search: string }> = ({ search }) => {
  const { currentUser, teams } = useAchilles();
  const workTeams = useWorkTeams();
  const [newTeamOpen, setNewTeamOpen] = useState(false);
  const visibleTeams = useMemo(() => teams.filter((team) => teamMatchesQuery(team, search)), [teams, search]);

  if (!workTeams.enabled) return null;
  const canCreate = canDeleteOrCreateTeam(currentUser);

  return (
    <div className="mx-auto w-full max-w-[1040px] px-6 pt-3 pb-10 max-md:px-4">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div>
          <p className="text-xs font-medium text-fg-3">All teams</p>
          <p className="text-[11px] text-fg-3">Across the workspace</p>
        </div>
        {canCreate && (
          <Button variant="outline" size="sm" onClick={() => setNewTeamOpen(true)}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            New team
          </Button>
        )}
      </div>
      {visibleTeams.length === 0 ? (
        <p className="px-6 py-16 text-center text-sm text-fg-3">
          {search.trim() ? `No teams match “${search.trim()}”.` : 'No teams yet.'}
        </p>
      ) : (
        <ul aria-label="Teams" className="border-b border-border">
          {visibleTeams.map((team) => {
            const memberCount = teamMemberIds(team).length;
            const linkCount = workTeams.links.filter((link) => link.teamId === team.id).length;
            const pinned = workTeams.pinnedIds.includes(team.id);
            return (
              <li
                key={team.id}
                className="grid grid-cols-1 items-center gap-x-4 gap-y-2 border-b border-border px-2 py-3 last:border-b-0 md:grid-cols-[minmax(0,1.5fr)_minmax(0,0.8fr)_minmax(0,1fr)_2.5rem]"
              >
                <button
                  type="button"
                  onClick={() => workTeams.navigate({ kind: 'team', teamId: team.id, tab: 'work' })}
                  className="inline-flex min-h-10 min-w-0 items-start gap-2.5 rounded-md text-left transition-colors duration-150 hover:text-primary cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <TeamTile name={team.name} />
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-semibold text-foreground">{team.name}</span>
                    <span className="mt-0.5 block truncate text-xs text-fg-3">@{team.handle}</span>
                  </span>
                </button>
                <span className="truncate text-[13px] text-fg-2 max-md:pl-[38px]">
                  {memberCount} {memberCount === 1 ? 'member' : 'members'}
                </span>
                <button
                  type="button"
                  onClick={() => workTeams.navigate({ kind: 'team', teamId: team.id, tab: 'contexts' })}
                  aria-label={`Open contexts for ${team.name}`}
                  className="inline-flex min-h-9 items-center justify-start gap-1 justify-self-start rounded-md text-left text-[13px] text-fg-2 transition-colors duration-150 hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:pl-[38px]"
                >
                  <span className="tabular-nums">
                    {linkCount} {linkCount === 1 ? 'context' : 'contexts'}
                  </span>
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => workTeams.togglePin(team.id)}
                  aria-label={pinned ? `Unpin ${team.name}` : `Pin ${team.name}`}
                  aria-pressed={pinned}
                  title={pinned ? 'Unpin team' : 'Pin team'}
                  className={`grid h-9 w-9 place-items-center justify-self-start rounded-md transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11 max-md:w-11 ${
                    pinned ? 'bg-brand-soft text-brand-text' : 'text-fg-3 hover:bg-hover hover:text-foreground'
                  }`}
                >
                  {pinned ? <Pin className="h-3.5 w-3.5" aria-hidden="true" /> : <PinOff className="h-3.5 w-3.5" aria-hidden="true" />}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <CreateWorkTeamDialog open={newTeamOpen} onOpenChange={setNewTeamOpen} workTeams={workTeams} />
    </div>
  );
};
