import { useState } from 'react';
import { MessageSquareText, Plus } from 'lucide-react';
import { Button } from '../../../../../components/ui/button';
import type { WorkProduct } from '../../../../../api/clients/work/contexts';
import type { Opportunity } from '../client';
import { useOpportunitiesQuery } from '../data';
import { countOf } from '../../items/labels';
import type { ServerNavigation } from '../../contract';
import { useDirectoryIdentity } from '../../contexts/identity';
import { OpportunityCreateDialog } from './OpportunityCreateDialog';
import { OpportunityDetailDialog } from './OpportunityDetailDialog';
import {
  Badge,
  EmptyState,
  ErrorState,
  LoadingState,
  PRIORITY_LABEL,
  PRIORITY_TONE,
  formatTimestamp,
  type Tone,
} from '../ui';

export const STAGE_META: Record<string, { label: string; tone: Tone }> = {
  discovery: { label: 'Discovery', tone: 'purple' },
  in_delivery: { label: 'In delivery', tone: 'blue' },
  needs_relink: { label: 'Needs relink', tone: 'orange' },
  released: { label: 'Released', tone: 'green' },
  deferred: { label: 'Deferred', tone: 'gray' },
  archived: { label: 'Archived', tone: 'gray' },
};

export function DiscoveryTab({ product, open }: { product: WorkProduct; open: ServerNavigation['open'] }) {
  const { isGuest } = useDirectoryIdentity();
  const opportunitiesQuery = useOpportunitiesQuery(product.id);
  const canContribute = !isGuest && !product.isArchived;
  const [creating, setCreating] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedFallback, setSelectedFallback] = useState<Opportunity | null>(null);
  const opportunities = (opportunitiesQuery.data ?? []).slice().sort(
    (a, b) => a.rank - b.rank || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id),
  );
  const selected = opportunities.find((entry) => entry.id === selectedId) ?? selectedFallback;

  return (
    <div className="min-w-0 space-y-4 p-4 md:px-6">
      <div className="flex min-w-0 flex-wrap items-end justify-between gap-2">
        <h2 className="text-base font-semibold tracking-[-0.01em] text-foreground">
          Opportunities{' '}
          <span className="text-sm font-normal tabular-nums text-fg-3">
            {opportunitiesQuery.isSuccess ? opportunities.length : ''}
          </span>
        </h2>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => open({ kind: 'product', id: product.id, tab: 'roadmap' })}
          >
            Roadmap
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!canContribute}
            onClick={() => setCreating(true)}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            Add feedback
          </Button>
        </div>
      </div>

      {opportunitiesQuery.isPending ? (
        <LoadingState label="Loading opportunities…" />
      ) : opportunitiesQuery.isError ? (
        <ErrorState
          error={opportunitiesQuery.error}
          fallback="Opportunities could not be loaded."
          onRetry={() => void opportunitiesQuery.refetch()}
        />
      ) : opportunities.length === 0 ? (
        <EmptyState>
          No feedback yet. Add what customers tell you, then turn it into work.
        </EmptyState>
      ) : (
        <div className="min-w-0 divide-y divide-border rounded-lg border border-border bg-card">
          {opportunities.map((opportunity) => {
            const meta = STAGE_META[opportunity.stage] ?? { label: opportunity.stage, tone: 'gray' as Tone };
            return (
              <button
                key={opportunity.id}
                type="button"
                onClick={() => {
                  setSelectedId(opportunity.id);
                  setSelectedFallback(opportunity);
                }}
                className="flex w-full min-w-0 items-start gap-3 px-3 py-3 text-left hover:bg-hover/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <MessageSquareText className="mt-0.5 h-4 w-4 shrink-0 text-fg-3" aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className="block break-words text-[13px] font-medium text-foreground">
                    {opportunity.problem}
                  </span>
                  <span className="mt-0.5 block truncate text-[11px] text-fg-3">
                    {[
                      countOf(opportunity.evidenceCount, 'signal'),
                      opportunity.requiredItemIds.length > 0 && countOf(opportunity.requiredItemIds.length, 'linked work item'),
                      formatTimestamp(opportunity.updatedAt),
                    ].filter(Boolean).join(' · ')}
                  </span>
                </span>
                <span className="flex shrink-0 flex-wrap justify-end gap-1">
                  <Badge tone={PRIORITY_TONE[opportunity.priority] ?? 'gray'}>
                    {PRIORITY_LABEL[opportunity.priority] ?? opportunity.priority}
                  </Badge>
                  <Badge tone={meta.tone}>{meta.label}</Badge>
                </span>
              </button>
            );
          })}
        </div>
      )}

      {creating && (
        <OpportunityCreateDialog
          product={product}
          onClose={() => setCreating(false)}
          onCreated={(created) => {
            setCreating(false);
            setSelectedId(created.id);
            setSelectedFallback(created);
          }}
        />
      )}
      {selected && (
        <OpportunityDetailDialog
          product={product}
          opportunity={selected}
          open={open}
          onClose={() => {
            setSelectedId(null);
            setSelectedFallback(null);
          }}
        />
      )}
    </div>
  );
}
