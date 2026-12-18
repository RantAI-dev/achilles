import React, { useEffect, useState } from 'react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import type { WorkItemDetail } from '../../../../api/clients/work/items';
import type { WorkProject } from '../../../../api/clients/work/contexts';
import type { TeamResponse } from '../../../../api/clients/teams';
import { inputClass, labelClass } from '../../registryWork/formStyles';

export interface MoveWorkDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  detail: WorkItemDetail;
  projects: readonly WorkProject[];
  teams: readonly TeamResponse[];
  hasMoreProjects: boolean;
  loadingMoreProjects: boolean;
  onLoadMoreProjects: () => void;
  pending: boolean;
  error: string;
  onSubmit: (projectId: string | null, teamId: string | null) => void;
}

export const MoveWorkDialog: React.FC<MoveWorkDialogProps> = ({
  open,
  onOpenChange,
  detail,
  projects,
  teams,
  hasMoreProjects,
  loadingMoreProjects,
  onLoadMoreProjects,
  pending,
  error,
  onSubmit,
}) => {
  const [projectId, setProjectId] = useState(detail.projectId ?? '');
  const [teamId, setTeamId] = useState(detail.teamId ?? '');

  useEffect(() => {
    if (!open) return;
    setProjectId(detail.projectId ?? '');
    setTeamId(detail.teamId ?? '');
  }, [open, detail.id, detail.projectId, detail.teamId]);

  const activeProjects = projects.filter((project) => project.state !== 'archived');
  const projectInList = activeProjects.some((project) => project.id === projectId);
  const teamInList = teams.some((team) => team.id === teamId);

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent
        title="Move work"
        description="Moving changes the project context and keeps the item's key."
        className="max-w-md p-0 overflow-hidden"
      >
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (pending) return;
            onSubmit(projectId || null, teamId || null);
          }}
          className="flex flex-col"
        >
          <div className="space-y-3 p-5">
            <label className={labelClass}>
              <span>Destination project</span>
              <select
                aria-label="Destination project"
                value={projectId}
                disabled={pending}
                onChange={(event) => setProjectId(event.target.value)}
                className={inputClass}
              >
                <option value="">No project</option>
                {projectId && !projectInList && <option value={projectId}>Current project</option>}
                {activeProjects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
              {hasMoreProjects && (
                <button
                  type="button"
                  onClick={onLoadMoreProjects}
                  disabled={loadingMoreProjects || pending}
                  className="text-left text-[11px] font-medium text-primary hover:underline disabled:opacity-50 cursor-pointer"
                >
                  {loadingMoreProjects ? 'Loading projects…' : 'Load more projects'}
                </button>
              )}
            </label>
            <label className={labelClass}>
              <span>Destination team</span>
              <select
                aria-label="Destination team"
                value={teamId}
                disabled={pending}
                onChange={(event) => setTeamId(event.target.value)}
                className={inputClass}
              >
                <option value="">No team</option>
                {teamId && !teamInList && <option value={teamId}>Current team</option>}
                {teams.map((team) => (
                  <option key={team.id} value={team.id}>
                    {team.name}
                  </option>
                ))}
              </select>
            </label>
            {error && (
              <p
                role="alert"
                className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
              >
                {error}
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-5 py-3">
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => onOpenChange(false)}
              className="max-md:h-11"
            >
              Cancel
            </Button>
            <Button type="submit" disabled={pending} className="max-md:h-11">
              {pending ? 'Moving…' : 'Move work'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
