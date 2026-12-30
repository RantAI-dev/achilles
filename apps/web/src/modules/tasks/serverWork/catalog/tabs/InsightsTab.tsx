import { useMemo, useState } from 'react';
import { ArrowUpRight, Plus } from 'lucide-react';
import { Button } from '../../../../../components/ui/button';
import { formatUserFacingError, isApiError } from '../../../../../api/errors';
import type { WorkProduct } from '../../../../../api/clients/work/contexts';
import type { GoalDetail, MetricDetail, ObservationFollowup } from '../client';
import {
  useCatalogApi,
  useFeaturesQuery,
  useGoalsQuery,
  useInitiativesQuery,
  useLinkedProjects,
  useMetricsQuery,
} from '../data';
import { countOf, sentenceCase } from '../../items/labels';
import type { ServerNavigation } from '../../contract';
import { findUser, useDirectoryIdentity } from '../../contexts/identity';
import { CreateGoalDialog, CreateInitiativeDialog } from './GoalDialogs';
import { MetricCard } from './MetricCard';
import { AddMetricDialog, FollowUpDialog, ObservationDialog, type MetricTargets } from './MetricDialogs';
import {
  Badge,
  EmptyState,
  ErrorState,
  InlineAlert,
  LoadingState,
  ReadOnlyNotice,
  StatusNote,
  formatOn,
  type Tone,
} from '../ui';
import { useNameLabel } from '../../unknownName';

const OUTCOME_TONE: Record<string, Tone> = {
  pending: 'gray',
  met: 'green',
  missed: 'orange',
};

export function InsightsTab({ product, open }: { product: WorkProduct; open: ServerNavigation['open'] }) {
  const { currentUser, users, teams, isGuest, isAdmin } = useDirectoryIdentity();
  const nameLabel = useNameLabel();
  const { catalog, invalidate } = useCatalogApi();
  const canWrite = !isGuest && !product.isArchived;
  const featuresQuery = useFeaturesQuery(product.id, false);
  const linked = useLinkedProjects(product.id);
  const goalsQuery = useGoalsQuery();
  const initiativesQuery = useInitiativesQuery();
  const metricsQuery = useMetricsQuery();

  const [creatingGoal, setCreatingGoal] = useState(false);
  const [creatingInitiative, setCreatingInitiative] = useState(false);
  const [addingMetric, setAddingMetric] = useState(false);
  const [observationTarget, setObservationTarget] = useState<{
    metric: MetricDetail;
    correcting: boolean;
    latestId?: string;
  } | null>(null);
  const [followUpTarget, setFollowUpTarget] = useState<{ metric: MetricDetail; observationId: string } | null>(null);
  const [followUps, setFollowUps] = useState<Record<string, ObservationFollowup>>({});
  const [goalPendingId, setGoalPendingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const features = featuresQuery.data ?? [];
  const metrics = metricsQuery.data ?? [];
  const projectEntries = linked.entries;
  const projectOptions = projectEntries.map(({ project }) => ({ id: project.id, name: project.name }));
  const goalsAll = goalsQuery.data ?? [];
  const linkedProjectIds = new Set(projectEntries.map(({ project }) => project.id));
  const visibleGoals = useMemo(
    () =>
      goalsAll.filter(
        (goal) =>
          goal.productIds.includes(product.id) ||
          goal.productIds.length === 0 ||
          goal.projectIds.some((id) => linkedProjectIds.has(id)) ||
          goal.keyResults.some((kr) => metrics.some((metric) => metric.keyResultId === kr.id)),
      ),
    [goalsAll, metrics, product.id, projectEntries],
  );
  const visibleInitiatives = (initiativesQuery.data ?? []).filter(
    (initiative) =>
      initiative.productIds.includes(product.id) ||
      initiative.productIds.length === 0 ||
      initiative.projectIds.some((id) => linkedProjectIds.has(id)),
  );

  const featureNames = useMemo(() => new Map(features.map((feature) => [feature.id, feature.name])), [features]);
  const projectNames = useMemo(
    () => new Map(projectEntries.map(({ project }) => [project.id, project.name])),
    [projectEntries],
  );
  const keyResultNames = useMemo(
    () =>
      new Map(
        visibleGoals.flatMap((goal) =>
          goal.keyResults.map((kr) => [kr.id, `${goal.title} · ${kr.title}`] as const),
        ),
      ),
    [visibleGoals],
  );
  const featureIds = useMemo(() => new Set(features.map((feature) => feature.id)), [features]);
  const projectIds = useMemo(() => new Set(projectEntries.map(({ project }) => project.id)), [projectEntries]);
  const keyResultIds = useMemo(
    () => new Set(visibleGoals.flatMap((goal) => goal.keyResults.map((kr) => kr.id))),
    [visibleGoals],
  );

  const visibleMetrics = useMemo(
    () =>
      metrics
        .filter(
          (metric) =>
            (metric.featureId && featureIds.has(metric.featureId)) ||
            (metric.projectId && projectIds.has(metric.projectId)) ||
            (metric.keyResultId && keyResultIds.has(metric.keyResultId)),
        )
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    [metrics, featureIds, projectIds, keyResultIds],
  );

  const featuresById = useMemo(() => new Map(features.map((feature) => [feature.id, feature])), [features]);
  const projectsById = useMemo(
    () => new Map(projectEntries.map(({ project }) => [project.id, project])),
    [projectEntries],
  );
  const keyResultTargets = useMemo(() => {
    const map = new Map<string, { goal: GoalDetail; kr: GoalDetail['keyResults'][number] }>();
    for (const goal of goalsAll) {
      for (const kr of goal.keyResults) map.set(kr.id, { goal, kr });
    }
    return map;
  }, [goalsAll]);

  const targets: MetricTargets = useMemo(
    () => ({
      features: features.map((feature) => ({ id: feature.id, name: feature.name })),
      projects: projectOptions,
      keyResults: visibleGoals
        .filter((goal) => goal.status !== 'closed' && (isAdmin || goal.ownerId === currentUser.id))
        .flatMap((goal) =>
          goal.keyResults.map((kr) => ({ id: kr.id, name: `${goal.title} · ${kr.title}` })),
        ),
    }),
    [features, projectOptions, visibleGoals, isAdmin, currentUser.id],
  );

  const canRecordMetric = (metric: MetricDetail): boolean => {
    if (isGuest) return false;
    if (metric.keyResultId) {
      const target = keyResultTargets.get(metric.keyResultId);
      if (!target || target.goal.status === 'closed') return false;
      return (
        isAdmin ||
        metric.ownerId === currentUser.id ||
        target.kr.ownerId === currentUser.id ||
        target.goal.ownerId === currentUser.id
      );
    }
    if (metric.featureId) {
      if (product.isArchived) return false;
      const feature = featuresById.get(metric.featureId);
      return (
        isAdmin ||
        metric.ownerId === currentUser.id ||
        feature?.ownerId === currentUser.id ||
        product.ownerId === currentUser.id
      );
    }
    if (metric.projectId) {
      const project = projectsById.get(metric.projectId);
      if (!project || project.state === 'archived') return false;
      const isTeamLead =
        project.visibility !== 'private' &&
        Boolean(
          project.ownerTeamId &&
            teams.some((team) => team.id === project.ownerTeamId && team.leadId === currentUser.id),
        );
      return isAdmin || metric.ownerId === currentUser.id || project.leadId === currentUser.id || isTeamLead;
    }
    return false;
  };
  const hasMetricTargets =
    targets.features.length > 0 || targets.projects.length > 0 || targets.keyResults.length > 0;
  const metricsLoading =
    metricsQuery.isPending || featuresQuery.isPending || linked.isPending || goalsQuery.isPending;
  const metricsError = metricsQuery.isError
    ? metricsQuery.error
    : featuresQuery.isError
      ? featuresQuery.error
      : null;

  const resourceLabel = (metric: MetricDetail) => {
    if (metric.featureId) return `Feature · ${featureNames.get(metric.featureId) ?? 'Feature'}`;
    if (metric.projectId) return `Project · ${projectNames.get(metric.projectId) ?? 'Project'}`;
    if (metric.keyResultId) return `Key result · ${keyResultNames.get(metric.keyResultId) ?? 'Key result'}`;
    return 'Metric';
  };

  const changeGoalStatus = async (goal: GoalDetail, nextStatus: 'active' | 'closed') => {
    if (goalPendingId) return;
    setError(null);
    setStatus(null);
    setGoalPendingId(goal.id);
    try {
      await catalog.updateGoal(goal.id, { expectedVersion: goal.version, status: nextStatus });
      void invalidate();
      setStatus(nextStatus === 'active' ? 'Goal activated.' : 'Goal closed.');
    } catch (err) {
      if (isApiError(err, 'conflict')) {
        setError('This goal changed or still needs a key result before activation. Reload and try again.');
        void invalidate();
      } else {
        setError(formatUserFacingError(err, 'The goal could not be updated. Try again.'));
      }
    } finally {
      setGoalPendingId(null);
    }
  };

  const openFollowUp = (followUp: ObservationFollowup) => {
    if (followUp.workItemId) {
      open({ kind: 'item', id: followUp.workItemId });
      return;
    }
    if (followUp.opportunityId) {
      open({ kind: 'product', id: followUp.productId ?? product.id, tab: 'discovery' });
    }
  };

  return (
    <div className="min-w-0 space-y-4 p-4 md:px-6">
      <div className="flex min-w-0 flex-wrap items-end justify-between gap-2">
        <h2 className="text-base font-semibold tracking-[-0.01em] text-foreground">Insights</h2>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => open({ kind: 'dashboard', context: `product:${product.id}` })}
          >
            Open dashboard in Base
            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!canWrite || !hasMetricTargets}
            onClick={() => setAddingMetric(true)}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            Add metric
          </Button>
        </div>
      </div>
      {product.isArchived ? (
        <ReadOnlyNotice>Archived. Outcomes and follow-up history remain readable but cannot be changed.</ReadOnlyNotice>
      ) : !canWrite ? (
        <ReadOnlyNotice>View only. Guests cannot record outcomes or follow-ups.</ReadOnlyNotice>
      ) : null}
      <InlineAlert>{error}</InlineAlert>
      {status && <StatusNote>{status}</StatusNote>}

      <section aria-label="Goals" className="min-w-0 space-y-3 border-b border-border pb-5 last:border-b-0 last:pb-0">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-foreground">
            Goals{' '}
            <span className="font-normal tabular-nums text-fg-3">
              {goalsQuery.isSuccess ? visibleGoals.length : ''}
            </span>
          </h3>
          <Button type="button" size="sm" variant="outline" disabled={!canWrite} onClick={() => setCreatingGoal(true)}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            New goal
          </Button>
        </div>
        {goalsQuery.isPending ? (
          <LoadingState label="Loading goals…" className="py-2" />
        ) : goalsQuery.isError ? (
          <ErrorState error={goalsQuery.error} fallback="Goals could not be loaded." onRetry={() => void goalsQuery.refetch()} />
        ) : visibleGoals.length === 0 ? (
          <p className="text-sm text-fg-2">No goals linked to this product yet.</p>
        ) : (
          <ul className="divide-y divide-border">
            {visibleGoals.map((goal) => {
              const owner = findUser(users, goal.ownerId);
              const canEditGoal = canWrite && (isAdmin || goal.ownerId === currentUser.id);
              return (
                <li key={goal.id} className="min-w-0 py-3 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-[13px] font-medium text-foreground">{goal.title}</p>
                      <p className="mt-0.5 text-[11px] text-fg-3">
                        {goal.periodLabel} · {formatOn(goal.startsOn)} – {formatOn(goal.endsOn)} · {nameLabel(goal.ownerId, owner?.name)}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone={OUTCOME_TONE[goal.outcomeStatus] ?? 'gray'}>{sentenceCase(goal.outcomeStatus)}</Badge>
                      <Badge tone="gray">{sentenceCase(goal.status)}</Badge>
                    </div>
                  </div>
                  {goal.description && <p className="mt-1 whitespace-pre-wrap text-xs text-fg-2">{goal.description}</p>}
                  {goal.keyResults.length > 0 && (
                    <ul className="mt-2 space-y-1">
                      {goal.keyResults.map((kr) => (
                        <li key={kr.id} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                          <span className="min-w-0 truncate text-fg-2">{kr.title}</span>
                          <Badge tone={OUTCOME_TONE[kr.outcomeStatus] ?? 'gray'}>{sentenceCase(kr.outcomeStatus)}</Badge>
                        </li>
                      ))}
                    </ul>
                  )}
                  {canEditGoal && (goal.status === 'draft' || goal.status === 'active') && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {goal.status === 'draft' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={goalPendingId === goal.id}
                          onClick={() => void changeGoalStatus(goal, 'active')}
                        >
                          Activate goal
                        </Button>
                      )}
                      {goal.status === 'active' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={goalPendingId === goal.id}
                          onClick={() => void changeGoalStatus(goal, 'closed')}
                        >
                          Close goal
                        </Button>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section aria-label="Initiatives" className="min-w-0 space-y-3 border-b border-border pb-5 last:border-b-0 last:pb-0">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-foreground">
            Initiatives{' '}
            <span className="font-normal tabular-nums text-fg-3">
              {initiativesQuery.isSuccess ? visibleInitiatives.length : ''}
            </span>
          </h3>
          <Button type="button" size="sm" variant="outline" disabled={!canWrite} onClick={() => setCreatingInitiative(true)}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            New initiative
          </Button>
        </div>
        {initiativesQuery.isPending ? (
          <LoadingState label="Loading initiatives…" className="py-2" />
        ) : initiativesQuery.isError ? (
          <ErrorState error={initiativesQuery.error} fallback="Initiatives could not be loaded." onRetry={() => void initiativesQuery.refetch()} />
        ) : visibleInitiatives.length === 0 ? (
          <p className="text-sm text-fg-2">No initiatives linked to this product yet.</p>
        ) : (
          <ul className="divide-y divide-border">
            {visibleInitiatives.map((initiative) => (
              <li key={initiative.id} className="min-w-0 py-3 first:pt-0 last:pb-0">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-[13px] font-medium text-foreground">{initiative.title}</p>
                    <p className="mt-0.5 text-[11px] text-fg-3">
                      {nameLabel(initiative.ownerId, findUser(users, initiative.ownerId)?.name)} · {countOf(initiative.goalIds.length, 'goal')} ·{' '}
                      {countOf(initiative.projectIds.length, 'project')}
                    </p>
                  </div>
                  <Badge tone="blue">{sentenceCase(initiative.status)}</Badge>
                </div>
                {initiative.description && <p className="mt-1 whitespace-pre-wrap text-xs text-fg-2">{initiative.description}</p>}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-label="Metrics" className="min-w-0 space-y-3">
        <h3 className="text-sm font-semibold text-foreground">
          Metrics{' '}
          <span className="font-normal tabular-nums text-fg-3">
            {metricsLoading ? '' : visibleMetrics.length}
          </span>
        </h3>
        {metricsLoading ? (
          <LoadingState label="Loading metrics…" />
        ) : metricsError ? (
          <ErrorState
            error={metricsError}
            fallback="Metrics could not be loaded."
            onRetry={() => {
              if (metricsQuery.isError) void metricsQuery.refetch();
              if (featuresQuery.isError) void featuresQuery.refetch();
            }}
          />
        ) : visibleMetrics.length === 0 ? (
          <EmptyState>
            No results recorded yet. Define a metric for a feature, linked project or key result.
          </EmptyState>
        ) : (
          <div className="grid min-w-0 gap-3 lg:grid-cols-2">
            {visibleMetrics.map((metric) => (
              <MetricCard
                key={metric.id}
                metric={metric}
                resourceLabel={resourceLabel(metric)}
                canWrite={canWrite}
                canRecord={canRecordMetric(metric)}
                users={users}
                followUp={followUps[metric.id]}
                onLog={(value) => setObservationTarget({ metric: value, correcting: false })}
                onCorrect={(value, latestObservationId) =>
                  setObservationTarget({ metric: value, correcting: true, latestId: latestObservationId })
                }
                onCreateFollowUp={(value, observationId) =>
                  setFollowUpTarget({ metric: value, observationId })
                }
                onOpenFollowUp={openFollowUp}
              />
            ))}
          </div>
        )}
        {linked.isError && (
          <p role="status" className="text-xs text-fg-3">
            Linked project data is limited right now, so project metrics may be missing.
          </p>
        )}
      </section>

      {creatingGoal && (
        <CreateGoalDialog
          product={product}
          projects={projectOptions}
          onClose={() => setCreatingGoal(false)}
          onSaved={() => {
            setCreatingGoal(false);
            setStatus('Goal created.');
          }}
        />
      )}
      {creatingInitiative && (
        <CreateInitiativeDialog
          product={product}
          projects={projectOptions}
          goals={visibleGoals}
          onClose={() => setCreatingInitiative(false)}
          onSaved={() => {
            setCreatingInitiative(false);
            setStatus('Initiative created.');
          }}
        />
      )}
      {addingMetric && (
        <AddMetricDialog
          product={product}
          targets={targets}
          onClose={() => setAddingMetric(false)}
          onSaved={() => {
            setAddingMetric(false);
            setStatus('Metric created.');
          }}
        />
      )}
      {observationTarget && (
        <ObservationDialog
          key={`${observationTarget.metric.id}-${observationTarget.correcting ? 'correct' : 'log'}`}
          metric={observationTarget.metric}
          correcting={observationTarget.correcting}
          initialSupersedesId={observationTarget.latestId}
          onClose={() => setObservationTarget(null)}
          onSaved={() => {
            setObservationTarget(null);
            setStatus(observationTarget.correcting ? 'Correction recorded.' : 'Observation recorded.');
          }}
        />
      )}
      {followUpTarget && (
        <FollowUpDialog
          key={`${followUpTarget.metric.id}-${followUpTarget.observationId}`}
          product={product}
          metric={followUpTarget.metric}
          observationId={followUpTarget.observationId}
          onClose={() => setFollowUpTarget(null)}
          onSaved={(created) => {
            setFollowUps((prev) => ({ ...prev, [followUpTarget.metric.id]: created }));
            setFollowUpTarget(null);
            setStatus(
              created.targetKind === 'opportunity'
                ? 'Follow-up opportunity created.'
                : 'Standalone follow-up task created.',
            );
          }}
        />
      )}
    </div>
  );
}
