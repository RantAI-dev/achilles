import React from 'react';
import { WorkTeamsPage } from '../workTeams/ui/WorkTeamsPage';
import { CreateWorkDialog, type CreateWorkDefaults } from '../registryWork/CreateWorkDialog';
import type { WorkSurface } from '../workSurface';
import type { TeamPage } from '../workTeams/contract';

export interface WorkTeamPageProps extends WorkSurface {
  page: NonNullable<TeamPage>;
  onClose: () => void;
}

export type WorkTeamPageRenderer = (props: WorkTeamPageProps) => React.ReactNode;

export interface WorkTeamSlotProps extends WorkSurface {
  onClose: () => void;
  renderTeamPage?: WorkTeamPageRenderer;
}

export const WorkTeamSlot: React.FC<WorkTeamSlotProps> = ({ onClose, renderTeamPage, ...surface }) => {
  const page = surface.teams.page;
  if (!page) return null;
  if (renderTeamPage) return <>{renderTeamPage({ ...surface, page, onClose })}</>;
  return <DefaultWorkTeamPage {...surface} page={page} onClose={onClose} />;
};

const DefaultWorkTeamPage: React.FC<WorkTeamPageProps> = ({ onClose, ...surface }) => {
  const [defaults, setDefaults] = React.useState<CreateWorkDefaults | null>(null);
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      <button type="button" className="self-start px-4 py-2 text-xs text-fg-2 hover:text-foreground" onClick={onClose}>
        Back to Work
      </button>
      <WorkTeamsPage onCreateWork={setDefaults} onOpenWork={(id) => surface.open({ kind: 'item', id })} />
      <CreateWorkDialog open={defaults !== null} onOpenChange={(value) => { if (!value) setDefaults(null); }}
        surface={surface} defaults={defaults ?? undefined} />
    </section>
  );
};
