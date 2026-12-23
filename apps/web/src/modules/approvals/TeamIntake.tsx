import React from 'react';
import { useRequests } from './useRequests';
import { TeamQueue } from './TeamQueue';

/**
 * Team → Intake. Uses the same request queue, selection, permissions, and triage decisions as
 * Requests → Team inbox, scoped to this People team.
 */
export const TeamIntake: React.FC<{ teamId: string }> = ({ teamId }) => {
  const req = useRequests();
  const team = req.teams.find((t) => t.id === teamId);
  const queue = req.teamAccess(teamId).allowed ? req.teamQueue(teamId) : [];
  const openWork = req.workTeams.enabled
    ? req.workTeams.work(teamId, null, true).length
    : null;

  if (!team) {
    return (
      <section aria-label="Team intake" className="px-4 py-6 text-[13px] text-fg-3">
        Team intake is unavailable.
      </section>
    );
  }

  return (
    <section
      aria-label={`${team.name} team inbox`}
      className="flex h-full min-h-[420px] flex-col"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-[13px] font-semibold text-foreground">Team inbox</h2>
          <p className="mt-0.5 truncate text-xs text-fg-3">
            {team.name}
            {openWork !== null ? ` · ${openWork} open work ${openWork === 1 ? 'item' : 'items'}` : ''}
          </p>
        </div>
        <span className="shrink-0 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs font-medium tabular-nums text-fg-2">
          {queue.length}
        </span>
      </div>
      <div className="min-h-0 flex-1">
        <TeamQueue teamId={teamId} />
      </div>
    </section>
  );
};
