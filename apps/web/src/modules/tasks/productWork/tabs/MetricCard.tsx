import React from 'react';
import { ArrowUpRight } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import type { Metric } from '../model/types';
import {
  formatMetricValue,
  formatRelativeProgress,
  latestObservation,
  metricStatus,
  progressBarWidth,
  targetReached,
} from '../model/insights';
import { Badge, Card, formatDate } from '../ui/shared';
import type { TabBase } from '../ui/types';

export const MetricCard: React.FC<{
  metric: Metric;
  resourceLabel: string;
  releaseName?: string;
  today: string;
  getUser: TabBase['getUser'];
  canEdit: boolean;
  followUpState?: { observationId: string; ref?: { kind: 'opportunity' | 'task'; id: string } };
  onLog: () => void;
  onCorrect?: () => void;
  onCreateFollowUp: (observationId: string) => void;
  onOpenFollowUp: (ref: { kind: 'opportunity' | 'task'; id: string }) => void;
  onOpenRelease?: () => void;
}> = ({
  metric,
  resourceLabel,
  releaseName,
  today,
  getUser,
  canEdit,
  followUpState,
  onLog,
  onCorrect,
  onCreateFollowUp,
  onOpenFollowUp,
  onOpenRelease,
}) => {
  const latest = latestObservation(metric);
  const status = metricStatus(metric, today);
  const bar = latest ? progressBarWidth(metric, latest.value) : null;
  const relative = latest ? formatRelativeProgress(metric, latest.value) : null;
  const reached = latest ? targetReached(metric, latest.value) : false;
  const superseded = new Set(
    metric.observations.map((entry) => entry.supersedesId).filter((id): id is string => !!id)
  );
  return (
    <Card title={metric.name} aside={<Badge tone={status === 'Met' ? 'green' : status === 'Missed' ? 'orange' : 'gray'}>{status}</Badge>}>
      <div className="space-y-3">
        <p className="text-xs text-muted-foreground">
          {resourceLabel} · {metric.direction === 'increase' ? 'Higher is better' : 'Lower is better'} ·{' '}
          {metric.sourceKind === 'base' ? 'Base source' : 'Manual source'}
        </p>
        <div className="grid min-w-0 grid-cols-3 gap-2 text-center">
          {[
            ['Baseline', metric.baseline],
            ['Target', metric.target],
            ['Latest', latest?.value],
          ].map(([label, value]) => (
            <div key={label as string} className="min-w-0 rounded-md border border-border px-2 py-2">
              <p className="text-[11px] text-muted-foreground">{label}</p>
              <p className="truncate text-[13px] font-medium tabular-nums text-foreground">
                {typeof value === 'number' ? formatMetricValue(metric, value) : 'Pending'}
              </p>
            </div>
          ))}
        </div>
        {latest ? (
          <div className="space-y-1">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-primary"
                style={{ width: `${bar ?? (reached ? 100 : 0)}%` }}
              />
            </div>
            <p className="text-xs text-muted-foreground">
              {formatMetricValue(metric, latest.value)} observed {formatDate(latest.period)}
              {relative ? ` · ${relative} of gap` : ` · absolute only (baseline equals target)`}
              {' · '}
              {status}
            </p>
            {latest.learning && <p className="text-xs text-foreground">{latest.learning}</p>}
            <p className="text-[11px] text-muted-foreground">
              {latest.source} · {getUser(latest.recordedBy).name} · {formatDate(latest.recordedAt)}
            </p>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">Pending · no observations yet. Zero is a real measurement once recorded.</p>
        )}
        {releaseName && (
          <button
            type="button"
            onClick={onOpenRelease}
            className="inline-flex items-center gap-1 text-[11px] text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            Release · {releaseName}
            <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
          </button>
        )}
        <div className="flex flex-wrap gap-1.5">
          <Button type="button" size="sm" variant="outline" disabled={!canEdit} onClick={onLog}>
            Log observation
          </Button>
          {onCorrect && (
            <Button type="button" size="sm" variant="ghost" disabled={!canEdit} onClick={onCorrect}>
              Correct latest
            </Button>
          )}
          {followUpState?.ref ? (
            <Button type="button" size="sm" variant="ghost" onClick={() => onOpenFollowUp(followUpState.ref!)}>
              Open follow-up
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={!canEdit || !followUpState}
              onClick={() => followUpState && onCreateFollowUp(followUpState.observationId)}
            >
              Create follow-up
            </Button>
          )}
        </div>
        {metric.observations.length > 0 && (
          <details className="text-xs">
            <summary className="cursor-pointer text-muted-foreground">
              Observation history ({metric.observations.length})
            </summary>
            <ul className="mt-2 space-y-1.5">
              {metric.observations.map((entry) => (
                <li key={entry.id} className="min-w-0 rounded-md border border-border px-2 py-1.5">
                  <p className="flex flex-wrap items-center gap-1.5 text-foreground">
                    {formatMetricValue(metric, entry.value)} · {formatDate(entry.period)}
                    {superseded.has(entry.id) && <Badge tone="gray">Corrected</Badge>}
                    {entry.supersedesId && <Badge tone="blue">Correction</Badge>}
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    {entry.source} · {getUser(entry.recordedBy).name} · {formatDate(entry.recordedAt)}
                    {entry.learning ? ` · ${entry.learning}` : ''}
                  </p>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </Card>
  );
};

