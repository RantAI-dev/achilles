import React, { useState } from 'react';
import { ArrowUpRight, Plus } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import type { Metric, ProductKey } from '../model/types';
import { isProductKey, productIdOf } from '../model/types';
import { featureById } from '../model/catalog';
import {
  destinationsForProject,
  latestObservation,
} from '../model/insights';
import { useProductWorkStore } from '../store';
import { EmptyState } from '../ui/shared';
import type { TabBase } from '../ui/types';

import { MetricCard } from './MetricCard';
import { AddMetricDialog, ObservationDialog, FollowUpDialog } from './MetricDialogs';

export const InsightsTab: React.FC<
  TabBase & { onNavigateTab: (tab: string) => void }
> = (props) => {
  const {
    productKey,
    productName,
    workspace,
    canManage,
    archived,
    teams,
    projects,
    users,
    currentUser,
    viewerId,
    open,
    clock,
    today,
    addTask,
  } = props;
  const [metricDialog, setMetricDialog] = useState(false);
  const [observationFor, setObservationFor] = useState<{ metricId: string; supersedesId?: string } | null>(null);
  const [followUpFor, setFollowUpFor] = useState<{ metricId: string; observationId: string } | null>(null);
  const projectMap = new Map(projects.map((project) => [project.id, project]));
  const visibleMetrics = workspace.metrics.filter((metric) => {
    if (metric.featureId) return !!featureById(workspace, metric.featureId);
    if (metric.projectId) return projectMap.has(metric.projectId);
    return false;
  });
  const featureMetrics = visibleMetrics.filter((metric) => !!metric.featureId);
  const projectMetrics = visibleMetrics.filter((metric) => !!metric.projectId);
  const productKeys = teams.contexts
    .filter((context) => isProductKey(context.key))
    .map((context) => context.key as ProductKey);

  const openRef = (ref: { kind: 'opportunity' | 'task'; id: string }) => {
    if (ref.kind === 'task') {
      open({ kind: 'item', id: ref.id });
      return;
    }
    for (const [wsKey, ws] of Object.entries(props.workspaces)) {
      if (!wsKey.startsWith(`${viewerId}::`)) continue;
      if (ws.opportunities.some((entry) => entry.id === ref.id)) {
        if (ws.productKey === productKey) props.onNavigateTab('discovery');
        else open({ kind: 'product', id: productIdOf(ws.productKey), tab: 'discovery' });
        return;
      }
    }
  };

  const followUpRefFor = (metric: Metric) => {
    const latest = latestObservation(metric);
    if (!latest) return undefined;
    const prefix = `${latest.id}::`;
    const entry = Object.entries(workspace.followUps).find(([key]) => key.startsWith(prefix));
    return entry ? { observationId: latest.id, ref: entry[1] } : { observationId: latest.id, ref: undefined };
  };

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex min-w-0 flex-wrap items-end justify-between gap-2">
        <h2 className="text-base font-semibold tracking-[-0.01em] text-foreground">
          Insights{' '}
          <span className="text-sm font-normal tabular-nums text-muted-foreground">
            {visibleMetrics.length}
          </span>
        </h2>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => open({ kind: 'dashboard', context: productKey })}
          >
            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
            Open dashboard in Base
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!canManage || archived}
            title={!canManage ? 'View only — ask a product manager to add metrics.' : undefined}
            onClick={() => setMetricDialog(true)}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            Add metric
          </Button>
        </div>
      </div>

      {visibleMetrics.length === 0 ? (
        <EmptyState
          title="No results recorded yet"
          description={`Measure outcomes for a feature or a linked project in ${productName}. Actual values stay separate from work completion.`}
          action={
            <Button type="button" size="sm" disabled={!canManage || archived} onClick={() => setMetricDialog(true)}>
              Add metric
            </Button>
          }
        />
      ) : (
        <>
          <section className="min-w-0 space-y-2">
            <h3 className="text-[13px] font-semibold text-foreground">
              Feature results{' '}
              <span className="font-normal tabular-nums text-muted-foreground">{featureMetrics.length}</span>
            </h3>
            {featureMetrics.length === 0 ? (
              <p className="text-xs text-muted-foreground">No feature metrics yet.</p>
            ) : (
              <div className="grid min-w-0 gap-3 lg:grid-cols-2">
                {featureMetrics.map((metric) => (
                  <MetricCard
                    key={metric.id}
                    metric={metric}
                    resourceLabel={`Feature · ${featureById(workspace, metric.featureId!)?.name ?? 'Feature'}`}
                    releaseName={
                      metric.releaseId
                        ? workspace.releases.find((release) => release.id === metric.releaseId)?.snapshot?.name ??
                          workspace.releases.find((release) => release.id === metric.releaseId)?.name
                        : undefined
                    }
                    today={today}
                    getUser={props.getUser}
                    canEdit={canManage && !archived}
                    followUpState={followUpRefFor(metric)}
                    onLog={() => setObservationFor({ metricId: metric.id })}
                    onCorrect={
                      latestObservation(metric)
                        ? () =>
                            setObservationFor({
                              metricId: metric.id,
                              supersedesId: latestObservation(metric)!.id,
                            })
                        : undefined
                    }
                    onCreateFollowUp={(observationId) => setFollowUpFor({ metricId: metric.id, observationId })}
                    onOpenFollowUp={(ref) => openRef(ref)}
                    onOpenRelease={metric.releaseId ? () => props.onNavigateTab('releases') : undefined}
                  />
                ))}
              </div>
            )}
          </section>

          <section className="min-w-0 space-y-2">
            <h3 className="text-[13px] font-semibold text-foreground">
              Project results{' '}
              <span className="font-normal tabular-nums text-muted-foreground">{projectMetrics.length}</span>
            </h3>
            {projectMetrics.length === 0 ? (
              <p className="text-xs text-muted-foreground">No project outcomes yet.</p>
            ) : (
              <div className="grid min-w-0 gap-3 lg:grid-cols-2">
                {projectMetrics.map((metric) => (
                  <MetricCard
                    key={metric.id}
                    metric={metric}
                    resourceLabel={`Project · ${projectMap.get(metric.projectId!)?.name ?? 'Project'}`}
                    today={today}
                    getUser={props.getUser}
                    canEdit={canManage && !archived}
                    followUpState={followUpRefFor(metric)}
                    onLog={() => setObservationFor({ metricId: metric.id })}
                    onCorrect={
                      latestObservation(metric)
                        ? () =>
                            setObservationFor({
                              metricId: metric.id,
                              supersedesId: latestObservation(metric)!.id,
                            })
                        : undefined
                    }
                    onCreateFollowUp={(observationId) => setFollowUpFor({ metricId: metric.id, observationId })}
                    onOpenFollowUp={(ref) => openRef(ref)}
                  />
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {metricDialog && (
        <AddMetricDialog
          open={metricDialog}
          onClose={() => setMetricDialog(false)}
          workspace={workspace}
          projects={projects}
          users={users}
          currentUser={currentUser}
          productKey={productKey}
          viewerId={viewerId}
          today={today}
        />
      )}

      {observationFor && (
        <ObservationDialog
          open
          onClose={() => setObservationFor(null)}
          metric={workspace.metrics.find((entry) => entry.id === observationFor.metricId)}
          supersedesId={observationFor.supersedesId}
          today={today}
          currentUser={currentUser}
          onSave={(input) => {
            const message = useProductWorkStore
              .getState()
              .addObservation(
                viewerId,
                productKey,
                observationFor.metricId,
                input,
                currentUser.id,
                clock
              );
            if (message) return message;
            setObservationFor(null);
            return null;
          }}
        />
      )}

      {followUpFor && (
        <FollowUpDialog
          open
          onClose={() => setFollowUpFor(null)}
          metric={workspace.metrics.find((entry) => entry.id === followUpFor.metricId)}
          observationId={followUpFor.observationId}
          workspace={workspace}
          destinations={destinationsForProject(
            teams,
            productKeys,
            workspace.metrics.find((entry) => entry.id === followUpFor.metricId)?.projectId
          )}
          workspaceNames={new Map(
            Object.entries(props.workspaces)
              .filter(([key]) => key.startsWith(`${viewerId}::`))
              .map(([, ws]) => [
                ws.productKey,
                teams.contexts.find((context) => context.key === ws.productKey)?.name ?? ws.productKey,
              ])
          )}
          onOpenRef={openRef}
          onSave={(destinationKey) => {
            const metric = workspace.metrics.find((entry) => entry.id === followUpFor.metricId);
            const observation = metric?.observations.find((entry) => entry.id === followUpFor.observationId);
            if (!metric || !observation) return 'Observation not found.';
            const result = useProductWorkStore.getState().createMetricFollowUp({
              viewerId,
              sourceKey: productKey,
              metricId: metric.id,
              observationId: observation.id,
              destinationKey,
              sourceTitle: metric.name,
              sourceKind: observation.source,
              learning: observation.learning || metric.name,
              ownerId: currentUser.id,
              teams,
              createTask: (title, notes) =>
                addTask({
                  title,
                  notes,
                  projectId: undefined,
                  status: 'todo',
                  priority: 'medium',
                  sourceType: 'personal',
                  sourceLabel: 'Product insight follow-up',
                  sourceModule: 'tasks',
                  sourceEntityId: `${metric.id}:${observation.id}`,
                }),
              now: clock,
            });
            if (result.error) return result.error;
            setFollowUpFor(null);
            if (result.ref?.kind === 'task') open({ kind: 'item', id: result.ref.id });
            else if (result.ref?.kind === 'opportunity') openRef(result.ref);
            return null;
          }}
        />
      )}
    </div>
  );
};

