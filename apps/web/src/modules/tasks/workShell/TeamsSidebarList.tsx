import React, { useEffect, useState } from 'react';
import { ChevronDown, Inbox, List, Pin, Plus } from 'lucide-react';
import { cn } from '../../../lib/cn';
import { useRequests } from '../../approvals/useRequests';
import { TeamIcon } from '../workTeams/TeamIcon';
import type { TeamPage } from '../workTeams/contract';

type TeamTab = 'work' | 'intake';

export interface SidebarTeam {
  id: string;
  name: string;
}

interface TeamsSidebarListProps {
  teams: SidebarTeam[];
  page: TeamPage;
  pinnedIds: string[];
  openWork: (teamId: string) => number;
  intakeEnabled: boolean;
  itemClass: (active: boolean) => string;
  onOpen: (teamId: string, tab: TeamTab) => void;
  onTogglePin: (teamId: string) => void;
  onBrowse?: () => void;
}

const FOLD_KEY = 'achilles.work.teamsUnfolded';

/** Teams unfolded in the sidebar. Each folds on its own and stays as left, across visits. */
function useUnfoldedTeams(openId: string | null) {
  const [unfolded, setUnfolded] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(FOLD_KEY) ?? '[]');
      return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : [];
    } catch {
      return [];
    }
  });
  const save = (next: string[]) => {
    setUnfolded(next);
    try {
      localStorage.setItem(FOLD_KEY, JSON.stringify(next));
    } catch {
      // Storage full or blocked: the fold still works for this visit.
    }
  };
  // Opening a team from anywhere (a link, search, the back button) unfolds it.
  useEffect(() => {
    if (openId) setUnfolded((prev) => (prev.includes(openId) ? prev : [...prev, openId]));
  }, [openId]);
  const fold = (id: string) => save(unfolded.filter((x) => x !== id));
  const unfold = (id: string) => save(unfolded.includes(id) ? unfolded : [...unfolded, id]);
  return { isUnfolded: (id: string) => unfolded.includes(id), fold, unfold };
}

/** Requests waiting in a team's intake; only mounted for unfolded teams. */
const IntakeCount: React.FC<{ teamId: string }> = ({ teamId }) => {
  const req = useRequests();
  const waiting = req.teamAccess(teamId).allowed ? req.teamQueue(teamId).length : 0;
  if (!waiting) return null;
  return (
    <span
      aria-label={`${waiting} waiting`}
      className="ml-auto grid h-[18px] min-w-[18px] shrink-0 place-items-center rounded-full bg-badge px-[5px] text-[11px] font-semibold leading-none tabular-nums text-badge-foreground"
    >
      {waiting}
    </span>
  );
};

/**
 * My teams, like Linear: each team unfolds into Work and Intake so both are one click away. A folded
 * team opens its work and unfolds; an unfolded one folds without leaving the page.
 * Members and projects live in the team's details panel, not here.
 */
export const TeamsSidebarList: React.FC<TeamsSidebarListProps> = ({
  teams,
  page,
  pinnedIds,
  openWork,
  intakeEnabled,
  itemClass,
  onOpen,
  onTogglePin,
  onBrowse,
}) => {
  const openId = page?.kind === 'team' ? page.teamId : null;
  const openTab = page?.kind === 'team' ? page.tab : null;
  const { isUnfolded, fold, unfold } = useUnfoldedTeams(openId);
  return (
    <div className="mb-5 space-y-0.5">
      {teams.map((team) => {
        const current = team.id === openId;
        const open = isUnfolded(team.id);
        const pinned = pinnedIds.includes(team.id);
        const onIntake = current && openTab === 'intake';
        const onWork = current && !onIntake;
        return (
          <React.Fragment key={team.id}>
            <div className="group/team relative flex items-center">
              <button
                type="button"
                aria-expanded={open}
                onClick={() => {
                  if (open) return fold(team.id);
                  unfold(team.id);
                  onOpen(team.id, 'work');
                }}
                className={cn(itemClass(false), open && 'text-foreground')}
              >
                <TeamIcon name={team.name} id={team.id} />
                <span className="min-w-0 truncate">{team.name}</span>
                <ChevronDown
                  aria-hidden="true"
                  className={cn(
                    '-ml-1 h-3.5 w-3.5 shrink-0 text-fg-3 transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none',
                    !open && '-rotate-90',
                  )}
                />
              </button>
              <button
                type="button"
                onClick={() => onTogglePin(team.id)}
                aria-label={`${pinned ? 'Unpin' : 'Pin'} ${team.name}`}
                aria-pressed={pinned}
                className={cn(
                  'absolute right-1 grid h-6 w-6 place-items-center rounded-md text-fg-3 transition-opacity duration-150 hover:bg-muted hover:text-foreground aria-pressed:text-primary',
                  'opacity-0 group-hover/team:opacity-100 focus-visible:opacity-100',
                )}
              >
                <Pin className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
            {open && (
              <div role="group" aria-label={team.name} className="space-y-0.5">
                <button
                  type="button"
                  aria-current={onWork ? 'page' : undefined}
                  onClick={() => onOpen(team.id, 'work')}
                  className={cn(itemClass(onWork), 'pl-8')}
                >
                  <List className="h-4 w-4 shrink-0 opacity-80" aria-hidden="true" />
                  <span className="truncate">Work</span>
                  <span className="ml-auto shrink-0 text-xs tabular-nums text-fg-3">{openWork(team.id)}</span>
                </button>
                {intakeEnabled && (
                  <button
                    type="button"
                    aria-current={onIntake ? 'page' : undefined}
                    onClick={() => onOpen(team.id, 'intake')}
                    className={cn(itemClass(onIntake), 'pl-8')}
                  >
                    <Inbox className="h-4 w-4 shrink-0 opacity-80" aria-hidden="true" />
                    <span className="truncate">Intake</span>
                    <IntakeCount teamId={team.id} />
                  </button>
                )}
              </div>
            )}
          </React.Fragment>
        );
      })}
      {onBrowse && (
        <button type="button" onClick={onBrowse} className={itemClass(false)}>
          <Plus className="h-4 w-4 shrink-0 opacity-80" aria-hidden="true" />
          <span className="truncate">Browse teams</span>
        </button>
      )}
    </div>
  );
};
