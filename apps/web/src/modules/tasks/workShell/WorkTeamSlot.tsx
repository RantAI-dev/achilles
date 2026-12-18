import React from 'react';
import { ArrowUpRight, Users } from 'lucide-react';
import { useAccess } from '../../../api/AccessProvider';
import { Button } from '../../../components/ui/button';
import { useAchilles } from '../../../store/AchillesContext';
import { TeamIntake } from '../../approvals/TeamIntake';
import type { WorkSurface } from '../workSurface';
import type { TeamPage } from '../workTeams/contract';

export interface WorkTeamPageProps extends WorkSurface {
  page: NonNullable<TeamPage>;
  onClose: () => void;
}

export type WorkTeamPageRenderer = (props: WorkTeamPageProps) => React.ReactNode;

export interface WorkTeamSlotProps extends WorkSurface {
  onClose: () => void;
  /** The dedicated Teams UI mounts here; when absent a minimal real Team inbox fallback is shown. */
  renderTeamPage?: WorkTeamPageRenderer;
}

/**
 * Clean integration seam for the separate Teams UI. `teams.page` stays the source of truth:
 * the lead passes `renderTeamPage` to WorkShell and this slot replaces the fallback whole.
 */
export const WorkTeamSlot: React.FC<WorkTeamSlotProps> = ({ onClose, renderTeamPage, ...surface }) => {
  const page = surface.teams.page;
  if (!page) return null;
  if (renderTeamPage) return <>{renderTeamPage({ ...surface, page, onClose })}</>;
  return <DefaultWorkTeamPage {...surface} page={page} onClose={onClose} />;
};

const DefaultWorkTeamPage: React.FC<WorkTeamPageProps> = ({ page, onClose, ...surface }) => {
  const { teams, setContactsTab, setActiveModule } = useAchilles();
  const { canAccess } = useAccess();
  const canPeople = canAccess('contacts');
  const openPeople = () => {
    setContactsTab('teams');
    setActiveModule('contacts');
  };

  if (page.kind === 'roster') {
    const name = surface.teams.contexts.find((context) => context.key === page.context)?.name ?? 'Context';
    return (
      <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
        <header className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-3 md:px-6">
          <span className="grid h-9 w-9 place-items-center rounded-lg bg-muted text-fg-2" aria-hidden="true">
            <Users className="h-4 w-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-lg font-semibold tracking-[-0.01em] text-foreground">{name} teams</h1>
            <p className="text-xs text-fg-3">Context roster and participation.</p>
          </div>
          <Button type="button" variant="ghost" size="sm" onClick={onClose} className="h-8 max-md:h-11">
            Back to Work
          </Button>
        </header>
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <p className="max-w-md text-sm text-fg-2">
            This roster is ready for the dedicated Teams UI. Work teams remain available from the sidebar.
          </p>
          <Button type="button" variant="outline" size="sm" onClick={onClose} className="max-md:h-11">
            Back to Work
          </Button>
        </div>
      </div>
    );
  }

  const team = teams.find((row) => row.id === page.teamId);
  if (!team) {
    return (
      <div className="flex h-full flex-1 flex-col items-center justify-center gap-3 bg-background px-6 text-center">
        <h1 className="text-lg font-semibold text-foreground">Team not available</h1>
        <p className="max-w-sm text-sm text-fg-2">This team may be archived or outside your directory access.</p>
        <Button type="button" variant="outline" size="sm" onClick={onClose} className="max-md:h-11">
          Back to Work
        </Button>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-3 md:px-6">
        <span className="grid h-9 w-9 place-items-center rounded-lg bg-muted text-fg-2" aria-hidden="true">
          <Users className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-lg font-semibold tracking-[-0.01em] text-foreground">{team.name}</h1>
          <p className="truncate text-xs text-fg-3">@{team.handle} · Team intake</p>
        </div>
        {canPeople && (
          <Button type="button" variant="outline" size="sm" onClick={openPeople} className="h-8 max-md:h-11">
            People
            <ArrowUpRight className="h-3.5 w-3.5" />
          </Button>
        )}
        <Button type="button" variant="ghost" size="sm" onClick={onClose} className="h-8 max-md:h-11">
          Back to Work
        </Button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <TeamIntake teamId={team.id} />
      </div>
    </div>
  );
};
