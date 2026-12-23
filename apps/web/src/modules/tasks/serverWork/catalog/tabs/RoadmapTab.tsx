import { useState } from 'react';
import { Lightbulb, Plus } from 'lucide-react';
import { Button } from '../../../../../components/ui/button';
import type { WorkProduct } from '../../../../../api/clients/work/contexts';
import type { Opportunity } from '../client';
import { useOpportunitiesQuery } from '../data';
import { countOf } from '../../items/labels';
import type { ServerNavigation } from '../../contract';
import { useDirectoryIdentity } from '../../contexts/identity';
import { OpportunityCreateDialog } from './OpportunityCreateDialog';
import { OpportunityDetailDialog } from './OpportunityDetailDialog';
import { STAGE_META } from './DiscoveryTab';
import {
  Badge,
  EmptyState,
  ErrorState,
  LoadingState,
  PRIORITY_LABEL,
  PRIORITY_TONE,
  type Tone,
} from '../ui';

const HORIZONS = [
  ['now', 'Now'],
  ['next', 'Next'],
  ['later', 'Later'],
] as const;

export function RoadmapTab({ product, open }: { product: WorkProduct; open: ServerNavigation['open'] }) {
  const { isGuest } = useDirectoryIdentity();
  const opportunitiesQuery = useOpportunitiesQuery(product.id);
  const canContribute = !isGuest && !product.isArchived;
  const [creating, setCreating] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedFallback, setSelectedFallback] = useState<Opportunity | null>(null);
  const all = opportunitiesQuery.data ?? [];
  const selected = all.find((entry) => entry.id === selectedId) ?? selectedFallback;
  const deferred = all.filter((entry) => entry.stage === 'deferred');
  const released = all.filter((entry) => entry.stage === 'released');
  const laneEntries = (horizon: string) =>
    all
      .filter(
        (entry) =>
          entry.horizon === horizon &&
          entry.stage !== 'deferred' &&
          entry.stage !== 'archived' &&
          entry.stage !== 'released',
      )
      .slice()
      .sort((a, b) => a.rank - b.rank || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));

  const select = (opportunity: Opportunity) => {
    setSelectedId(opportunity.id);
    setSelectedFallback(opportunity);
  };
  const card = (opportunity: Opportunity) => {
    const meta = STAGE_META[opportunity.stage] ?? { label: opportunity.stage, tone: 'gray' as Tone };
    return (
      <button
        key={opportunity.id}
        type="button"
        onClick={() => select(opportunity)}
        className="min-w-0 w-full rounded-md border border-border bg-card p-3 text-left hover:bg-hover/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <span className="flex flex-wrap items-center gap-1.5 text-[11px] text-fg-3">
          <Lightbulb className="h-3.5 w-3.5" aria-hidden="true" />
          {countOf(opportunity.evidenceCount, 'signal')}
          <Badge tone={PRIORITY_TONE[opportunity.priority] ?? 'gray'}>
            {PRIORITY_LABEL[opportunity.priority] ?? opportunity.priority}
          </Badge>
          <Badge tone={meta.tone}>{meta.label}</Badge>
        </span>
        <span className="mt-1.5 block break-words text-[13px] font-medium text-foreground">
          {opportunity.problem}
        </span>
        {opportunity.evidenceContext && (
          <span className="mt-1 line-clamp-2 block text-xs text-fg-2">{opportunity.evidenceContext}</span>
        )}
        {opportunity.requiredItemIds.length > 0 && (
          <span className="mt-2 block text-[11px] text-fg-3">
            {countOf(opportunity.requiredItemIds.length, 'required work item')}
          </span>
        )}
      </button>
    );
  };

  return (
    <div className="min-w-0 space-y-4 p-4 md:px-6">
      <div className="flex min-w-0 flex-wrap items-end justify-between gap-2">
        <h2 className="text-base font-semibold tracking-[-0.01em] text-foreground">Roadmap</h2>
        <Button type="button" size="sm" disabled={!canContribute} onClick={() => setCreating(true)}>
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          Add feedback
        </Button>
      </div>

      {opportunitiesQuery.isPending ? (
        <LoadingState label="Loading roadmap…" />
      ) : opportunitiesQuery.isError ? (
        <ErrorState
          error={opportunitiesQuery.error}
          fallback="Roadmap opportunities could not be loaded."
          onRetry={() => void opportunitiesQuery.refetch()}
        />
      ) : all.length === 0 ? (
        <EmptyState>
          Roadmap is empty. Add feedback to prioritize opportunities into Now, Next or Later.
        </EmptyState>
      ) : (
        <>
          <div className="grid min-w-0 gap-3 md:grid-cols-3">
            {HORIZONS.map(([key, label]) => {
              const entries = laneEntries(key);
              return (
                <section key={key} aria-label={`${label} lane`} className="min-w-0 rounded-lg bg-muted/40 p-3">
                  <h3 className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
                    {label}
                    <span className="font-normal tabular-nums text-fg-3">{entries.length}</span>
                  </h3>
                  <div className="space-y-2">
                    {entries.length === 0 ? (
                      <p className="px-1 py-2 text-xs text-fg-3">
                        No opportunities here
                      </p>
                    ) : (
                      entries.map(card)
                    )}
                  </div>
                </section>
              );
            })}
          </div>

          {deferred.length > 0 && (
            <section aria-label="Deferred opportunities" className="min-w-0 space-y-2">
              <h3 className="text-[13px] font-semibold text-foreground">
                Deferred <span className="font-normal tabular-nums text-fg-3">{deferred.length}</span>
              </h3>
              <div className="grid min-w-0 gap-2 sm:grid-cols-2">{deferred.map(card)}</div>
            </section>
          )}

          {released.length > 0 && (
            <section aria-label="Released opportunities" className="min-w-0 space-y-2">
              <h3 className="text-[13px] font-semibold text-foreground">
                Released <span className="font-normal tabular-nums text-fg-3">{released.length}</span>
              </h3>
              <div className="min-w-0 divide-y divide-border rounded-lg border border-border bg-card">
                {released.map((opportunity) => (
                  <button
                    key={opportunity.id}
                    type="button"
                    onClick={() => select(opportunity)}
                    className="flex w-full min-w-0 items-center justify-between gap-2 px-3 py-2.5 text-left hover:bg-hover/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">{opportunity.problem}</span>
                    <Badge tone="green">Released</Badge>
                  </button>
                ))}
              </div>
            </section>
          )}
        </>
      )}

      {creating && (
        <OpportunityCreateDialog
          product={product}
          onClose={() => setCreating(false)}
          onCreated={(created) => {
            setCreating(false);
            select(created);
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
