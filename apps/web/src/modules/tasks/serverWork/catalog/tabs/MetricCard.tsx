import { useMemo } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { Button } from '../../../../../components/ui/button';
import type { MetricDetail, ObservationFollowup } from '../client';
import { useMetricObservationsQuery } from '../data';
import {
  Badge,
  EmptyState,
  LoadingState,
  StatusNote,
  type Tone,
} from '../ui';

const STATUS_META: Record<string, { label: string; tone: Tone }> = {
  pending: { label: 'Pending', tone: 'gray' },
  met: { label: 'Met', tone: 'green' },
  missed: { label: 'Missed', tone: 'orange' },
};

export function formatMetricValue(metric: Pick<MetricDetail, 'unit'>, value: number | null | undefined): string {
  if (value === null || value === undefined) return 'Pending';
  const number = Number.isInteger(value) ? value.toLocaleString('en-US') : value.toLocaleString('en-US', { maximumFractionDigits: 1 });
  if (metric.unit === 'proportion_percent' || metric.unit === 'percent') return `${number}%`;
  if (metric.unit === 'days') return `${number} days`;
  if (metric.unit === 'hours') return `${number} hours`;
  return `${number} ${metric.unit}`;
}

export function MetricCard({
  metric,
  resourceLabel,
  releaseName,
  canWrite,
  users,
  followUp,
  onLog,
  onCorrect,
  onCreateFollowUp,
  onOpenFollowUp,
}: {
  metric: MetricDetail;
  resourceLabel: string;
  releaseName?: string;
  canWrite: boolean;
  users: ReadonlyArray<{ id: string; name: string }>;
  followUp?: ObservationFollowup;
  onLog: (metric: MetricDetail) => void;
  onCorrect: (metric: MetricDetail, latestObservationId: string) => void;
  onCreateFollowUp: (metric: MetricDetail, latestObservationId: string) => void;
  onOpenFollowUp: (followUp: ObservationFollowup) => void;
}) {
  const observationsQuery = useMetricObservationsQuery(metric.id);
  const observations = observationsQuery.data ?? [];
  const ordered = useMemo(
    () =>
      observations.slice().sort(
        (a, b) =>
          b.observedOn.localeCompare(a.observedOn) ||
          b.recordedAt.localeCompare(a.recordedAt) ||
          b.id.localeCompare(a.id),
      ),
    [observations],
  );
  const latest = ordered[0];
  const superseded = useMemo(
    () => new Set(observations.map((entry) => entry.supersedesId).filter((id): id is string => Boolean(id))),
    [observations],
  );
  const status = STATUS_META[metric.status] ?? { label: metric.status, tone: 'gray' as Tone };
  const showProgress = metric.clampedProgressPercent !== null && metric.clampedProgressPercent !== undefined;
  const owner = users.find((user) => user.id === metric.ownerId)?.name;

  return (
    <section aria-label={`Metric ${metric.name}`} className="min-w-0 rounded-lg border border-border bg-card p-4">
      <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="break-words text-sm font-semibold text-foreground">{metric.name}</h3>
          <p className="mt-0.5 text-[11px] text-fg-3">
            {resourceLabel} · {metric.direction === 'lower_is_better' ? 'Lower is better' : 'Higher is better'}
            {owner ? ` · ${owner}` : ''}
            {metric.windowLabel ? ` · ${metric.windowLabel}` : ''}
          </p>
        </div>
        <Badge tone={status.tone}>{status.label}</Badge>
      </div>

      <dl className="mb-3 grid grid-cols-3 gap-2 text-center">
        <div className="rounded-md bg-muted/40 px-2 py-2">
          <dt className="text-[10px] uppercase tracking-wide text-fg-3">Baseline</dt>
          <dd className="mt-0.5 truncate text-sm font-semibold tabular-nums text-foreground">{formatMetricValue(metric, metric.baseline)}</dd>
        </div>
        <div className="rounded-md bg-muted/40 px-2 py-2">
          <dt className="text-[10px] uppercase tracking-wide text-fg-3">Target</dt>
          <dd className="mt-0.5 truncate text-sm font-semibold tabular-nums text-foreground">{formatMetricValue(metric, metric.target)}</dd>
        </div>
        <div className="rounded-md bg-muted/40 px-2 py-2">
          <dt className="text-[10px] uppercase tracking-wide text-fg-3">Actual</dt>
          <dd className="mt-0.5 truncate text-sm font-semibold tabular-nums text-foreground">
            {formatMetricValue(metric, metric.latestValue ?? null)}
          </dd>
        </div>
      </dl>

      {showProgress && (
        <div className="mb-2 flex items-center gap-2">
          <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted" aria-hidden="true">
            <span className="block h-full rounded-full bg-primary" style={{ width: `${metric.clampedProgressPercent ?? 0}%` }} />
          </span>
          <span className="shrink-0 text-[11px] tabular-nums text-fg-2">
            {metric.relativeProgressPercent !== null && metric.relativeProgressPercent !== undefined
              ? `${metric.relativeProgressPercent.toFixed(1)}% to target`
              : `${metric.clampedProgressPercent?.toFixed(1)}%`}
          </span>
        </div>
      )}
      {!showProgress && metric.latestValue !== null && metric.latestValue !== undefined && metric.baseline === metric.target && (
        <p className="mb-2 text-[11px] text-fg-3">Baseline equals target, so relative progress is not shown.</p>
      )}
      <p className="mb-3 text-[11px] text-fg-3">
        {metric.absoluteDelta !== null && metric.absoluteDelta !== undefined
          ? `Change from baseline ${metric.absoluteDelta > 0 ? '+' : ''}${metric.absoluteDelta}`
          : 'No measured change yet'}
        {metric.latestObservedOn ? ` · Latest ${metric.latestObservedOn}` : ''}
        {metric.reviewOn ? ` · Review ${metric.reviewOn}` : ''}
        {metric.sourceKind === 'base' ? ' · Base source' : ' · Manual source'}
        {releaseName ? ` · Release ${releaseName}` : ''}
      </p>

      <div className="flex flex-wrap gap-1.5">
        <Button type="button" size="sm" variant="outline" disabled={!canWrite} onClick={() => onLog(metric)}>
          Log observation
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={!canWrite || !latest}
          onClick={() => latest && onCorrect(metric, latest.id)}
        >
          Correct latest
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={!canWrite || !latest}
          onClick={() => latest && onCreateFollowUp(metric, latest.id)}
        >
          Create follow-up
        </Button>
      </div>

      {followUp && (
        <div className="mt-3 rounded-md border border-border bg-muted/30 p-2.5">
          <StatusNote>
            Follow-up created as {followUp.targetKind === 'opportunity' ? 'an opportunity' : 'a standalone task'}.
          </StatusNote>
          <Button type="button" size="sm" variant="ghost" className="mt-1" onClick={() => onOpenFollowUp(followUp)}>
            Open follow-up
            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        </div>
      )}

      {observationsQuery.isPending ? (
        <LoadingState label="Loading observations…" className="mt-3 py-1" />
      ) : observationsQuery.isError ? (
        <p role="status" className="mt-3 text-[11px] text-fg-3">Observation history is unavailable.</p>
      ) : observations.length === 0 ? (
        <EmptyState className="mt-3 py-3">No observations recorded yet.</EmptyState>
      ) : (
        <details className="mt-3 text-xs">
          <summary className="cursor-pointer text-fg-2">Observation history ({observations.length})</summary>
          <ul className="mt-2 space-y-1.5">
            {ordered.map((entry) => (
              <li key={entry.id} className="rounded-md border border-border px-2.5 py-2">
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <span className="font-medium text-foreground">
                    {formatMetricValue(metric, entry.value)} · {entry.observedOn}
                  </span>
                  <span className="flex gap-1">
                    {superseded.has(entry.id) && <Badge tone="gray">Corrected</Badge>}
                    {entry.supersedesId && <Badge tone="blue">Correction</Badge>}
                  </span>
                </div>
                {entry.learning && <p className="mt-1 whitespace-pre-wrap text-fg-2">{entry.learning}</p>}
                <p className="mt-0.5 text-[11px] text-fg-3">
                  {entry.sourceKind} · {users.find((user) => user.id === entry.recordedBy)?.name ?? 'Team member'}
                </p>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
