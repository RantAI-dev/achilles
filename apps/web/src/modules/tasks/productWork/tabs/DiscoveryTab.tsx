import React, { useState } from 'react';
import { MessageSquareText, Plus } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { opportunityStatusFromTeams } from '../model/discovery';
import { CreateFeedbackDialog } from './CreateFeedbackDialog';
import { FeedbackDetailDialog } from './FeedbackDetailDialog';
import { Badge, EmptyState, PRIORITY_TONE } from '../ui/shared';
import type { TabBase } from '../ui/types';
import { countOf } from '../../serverWork/items/labels';

export const DiscoveryTab: React.FC<
  TabBase & {
    onOpenFeature: (id: string) => void;
    onNavigateTab: (tab: string) => void;
  }
> = (props) => {
  const { workspace, canManage, archived, productKey, teams, items } = props;
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const opportunities = [...workspace.opportunities].sort(
    (a, b) => a.rank - b.rank || b.createdAt.localeCompare(a.createdAt)
  );

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex min-w-0 flex-wrap items-end justify-between gap-2">
        <h2 className="text-base font-semibold tracking-[-0.01em] text-foreground">
          Opportunities{' '}
          <span className="text-sm font-normal tabular-nums text-muted-foreground">
            {opportunities.length}
          </span>
        </h2>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => props.onNavigateTab('roadmap')}
          >
            Roadmap
          </Button>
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
      </div>

      {opportunities.length === 0 ? (
        <EmptyState
          title="No feedback yet"
          description="Add customer feedback to start discovery. Signals are counted separately from work items."
          action={
            <Button
              type="button"
              size="sm"
              disabled={!canManage || archived}
              onClick={() => setCreating(true)}
            >
              Add feedback
            </Button>
          }
        />
      ) : (
        <div className="min-w-0 divide-y divide-border rounded-lg border border-border bg-card">
          {opportunities.map((opportunity) => {
            const status = opportunityStatusFromTeams(workspace, opportunity, teams, items, productKey);
            return (
              <button
                key={opportunity.id}
                type="button"
                onClick={() => setSelected(opportunity.id)}
                className="flex min-w-0 w-full items-start gap-3 px-3 py-3 text-left outline-none transition-colors hover:bg-hover/60 focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <MessageSquareText className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium text-foreground">
                    {opportunity.title}
                  </span>
                  <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
                    {countOf(opportunity.evidence.length, 'signal')} · {opportunity.priority} priority ·{' '}
                    {opportunity.itemIds.length} linked · {opportunity.stage}
                  </span>
                </span>
                <span className="flex shrink-0 flex-wrap justify-end gap-1">
                  <Badge tone={PRIORITY_TONE[opportunity.priority]}>{opportunity.priority}</Badge>
                  <Badge
                    tone={
                      status === 'Released'
                        ? 'green'
                        : status === 'Needs relink'
                          ? 'orange'
                          : status === 'In delivery'
                            ? 'blue'
                            : 'gray'
                    }
                  >
                    {status}
                  </Badge>
                </span>
              </button>
            );
          })}
        </div>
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
