import React, { useState } from 'react';
import { Lightbulb, Plus } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { opportunityStatusFromTeams, sortedRoadmap } from '../model/discovery';
import { CreateFeedbackDialog } from './CreateFeedbackDialog';
import { FeedbackDetailDialog } from './FeedbackDetailDialog';
import { Badge, EmptyState, PRIORITY_TONE } from '../ui/shared';
import type { TabBase } from '../ui/types';

export const RoadmapTab: React.FC<
  TabBase & {
    onOpenFeature: (id: string) => void;
    onNavigateTab: (tab: string) => void;
  }
> = (props) => {
  const { workspace, canManage, archived, productKey, teams, items } = props;
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const lanes = sortedRoadmap(workspace, (opportunity) =>
    opportunityStatusFromTeams(workspace, opportunity, teams, items, productKey)
  );
  const released = workspace.opportunities.filter(
    (opportunity) =>
      opportunityStatusFromTeams(workspace, opportunity, teams, items, productKey) === 'Released'
  );

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex min-w-0 flex-wrap items-end justify-between gap-2">
        <h2 className="text-base font-semibold tracking-[-0.01em] text-foreground">Roadmap</h2>
        <Button
          type="button"
          size="sm"
          disabled={!canManage || archived}
          title={!canManage ? 'View only — ask a product manager to add feedback.' : undefined}
          onClick={() => setCreating(true)}
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          Add feedback
        </Button>
      </div>

      <div className="grid min-w-0 gap-3 md:grid-cols-3">
        {(['Now', 'Next', 'Later'] as const).map((lane) => (
          <section key={lane} className="min-w-0 rounded-lg border border-border bg-muted/20 p-3">
            <h3 className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
              {lane}
              <span className="font-normal tabular-nums text-muted-foreground">
                {lanes[lane].length}
              </span>
            </h3>
            <div className="space-y-2">
              {lanes[lane].length === 0 && (
                <p className="rounded-md border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
                  No ideas here
                </p>
              )}
              {lanes[lane].map((opportunity) => (
                <button
                  key={opportunity.id}
                  type="button"
                  onClick={() => setSelected(opportunity.id)}
                  className="min-w-0 w-full rounded-md border border-border bg-card p-3 text-left outline-none transition-colors hover:bg-hover/60 focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <span className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                    <Lightbulb className="h-3.5 w-3.5" aria-hidden="true" />
                    {opportunity.evidence.length} signals
                    <Badge tone={PRIORITY_TONE[opportunity.priority]}>{opportunity.priority}</Badge>
                  </span>
                  <span className="mt-1.5 block break-words text-[13px] font-medium text-foreground">
                    {opportunity.title}
                  </span>
                  <span className="mt-1 block line-clamp-2 text-xs text-muted-foreground">
                    {opportunity.problem}
                  </span>
                  <span className="mt-2 block text-[11px] text-muted-foreground">
                    {opportunity.priority} priority · {opportunity.itemIds.length} items
                  </span>
                </button>
              ))}
            </div>
          </section>
        ))}
      </div>

      {lanes.Deferred.length > 0 && (
        <section className="min-w-0">
          <h3 className="mb-2 text-[13px] font-semibold text-foreground">
            Deferred <span className="font-normal tabular-nums text-muted-foreground">{lanes.Deferred.length}</span>
          </h3>
          <div className="grid min-w-0 gap-2 sm:grid-cols-2">
            {lanes.Deferred.map((opportunity) => (
              <button
                key={opportunity.id}
                type="button"
                onClick={() => setSelected(opportunity.id)}
                className="min-w-0 rounded-md border border-border bg-card p-3 text-left outline-none hover:bg-hover/60 focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <span className="block truncate text-[13px] font-medium text-foreground">
                  {opportunity.title}
                </span>
                <span className="mt-1 block text-[11px] text-muted-foreground">
                  {opportunity.evidence.length} signals · {opportunity.itemIds.length} items
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      <section className="min-w-0">
        <h3 className="mb-2 text-[13px] font-semibold text-foreground">
          Released <span className="font-normal tabular-nums text-muted-foreground">{released.length}</span>
        </h3>
        {released.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">No released feedback yet.</p>
        ) : (
          <div className="min-w-0 divide-y divide-border rounded-lg border border-border bg-card">
            {released.map((opportunity) => (
              <button
                key={opportunity.id}
                type="button"
                onClick={() => setSelected(opportunity.id)}
                className="flex min-w-0 w-full items-center justify-between gap-2 px-3 py-2.5 text-left outline-none hover:bg-hover/60 focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">
                  {opportunity.title}
                </span>
                <Badge tone="green">Released</Badge>
              </button>
            ))}
          </div>
        )}
      </section>

      {workspace.opportunities.length === 0 && (
        <EmptyState
          title="Roadmap is empty"
          description="Add feedback to prioritize opportunities into Now, Next or Later."
          action={
            <Button type="button" size="sm" disabled={!canManage || archived} onClick={() => setCreating(true)}>
              Add feedback
            </Button>
          }
        />
      )}

      {creating && (
        <CreateFeedbackDialog
          {...props}
          dialogOpen={creating}
          onClose={() => setCreating(false)}
          onCreated={(id) => setSelected(id)}
        />
      )}
      {selected && (
        <FeedbackDetailDialog
          {...props}
          opportunityId={selected}
          onClose={() => setSelected(null)}
        />
      )}
    </div>
  );
};
