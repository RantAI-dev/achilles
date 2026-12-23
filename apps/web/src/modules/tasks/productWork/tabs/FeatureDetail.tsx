import React, { useEffect, useMemo, useState } from 'react';
import {
  ChevronRight,
  GitBranch,
  Layers,
  Link2,
  Plus,
  Pencil,
} from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import type { TaskItem } from '../../../../types/achilles';
import type { Feature, ProductKey, ProductWorkspaceState } from '../model/types';
import { productIdOf } from '../model/types';
import {
  childFeatures,
  descendantFeatureIds,
  featureById,
} from '../model/catalog';
import {
  featureWorkRows,
  itemLinksAcrossProducts,
} from '../model/membership';
import { opportunityStatusFromTeams } from '../model/discovery';
import {
  formatMetricValue,
  formatRelativeProgress,
  latestObservation,
  metricStatus,
  progressBarWidth,
  targetReached,
} from '../model/insights';
import { FeatureEditorDialog } from './FeatureEditorDialog';
import { FeatureOverviewSection } from './FeatureOverviewSection';
import {
  TaskRow,
  LinkWorkDialog,
  DocDialog,
  DecisionDialog,
} from './FeatureDialogs';
import { FeatureDecisionsSection } from './FeatureDecisionsSection';
import { useProductWorkStore } from '../store';
import {
  Badge,
  Card,
  CheckField,
  EmptyState,
  ReadOnlyNotice,
  StageBadge,
  formatDate,
} from '../ui/shared';
import type { TabBase } from '../ui/types';
import { countOf } from '../../serverWork/items/labels';

const FEATURE_TABS = ['Overview', 'Work', 'Feedback', 'Releases', 'Metrics', 'Decisions'] as const;
type FeatureTab = (typeof FEATURE_TABS)[number];

function normalizeTab(value?: string): FeatureTab {
  const lower = (value ?? '').toLowerCase();
  return FEATURE_TABS.find((tab) => tab.toLowerCase() === lower) ?? 'Overview';
}

function findFeatureEverywhere(
  workspaces: Record<string, ProductWorkspaceState>,
  viewerId: string,
  id: string
): { feature: Feature; key: ProductKey; workspace: ProductWorkspaceState } | undefined {
  for (const [wsKey, workspace] of Object.entries(workspaces)) {
    if (!wsKey.startsWith(`${viewerId}::`)) continue;
    const feature = workspace.features.find((entry) => entry.id === id);
    if (feature) return { feature, key: workspace.productKey, workspace };
  }
  return undefined;
}

export const FeatureDetail: React.FC<
  TabBase & {
    featureId: string;
    tab?: string;
    onBack: () => void;
    onOpenFeature: (id: string, tab?: string) => void;
    onNavigateTab: (tab: string) => void;
  }
> = (props) => {
  const {
    featureId,
    tab,
    onBack,
    onOpenFeature,
    onNavigateTab,
    workspace,
    productKey,
    productName,
    canManage,
    archived,
    teams,
    items,
    projects,
    getUser,
    viewerId,
    workspaces,
    open,
    currentUser,
    clock,
    today,
  } = props;
  const feature = featureById(workspace, featureId);
  const [activeTab, setActiveTab] = useState<FeatureTab>(() => normalizeTab(tab));
  useEffect(() => {
    setActiveTab(normalizeTab(tab));
  }, [featureId, tab]);
  const [includeChildren, setIncludeChildren] = useState(true);
  const [editing, setEditing] = useState<'edit' | 'child' | null>(null);
  const [linkDialog, setLinkDialog] = useState(false);
  const [docDialog, setDocDialog] = useState(false);
  const [decisionDialog, setDecisionDialog] = useState(false);
  const subtreeIds = useMemo(
    () => new Set(feature ? descendantFeatureIds(workspace, feature.id) : []),
    [workspace, feature]
  );

  if (!feature) {
    return (
      <EmptyState
        title="Feature not found"
        description="This feature may have moved or is not visible in this product."
        action={
          <Button type="button" size="sm" variant="outline" onClick={onBack}>
            Back to catalog
          </Button>
        }
      />
    );
  }

  const editable = canManage && !archived;
  const retired = feature.stage === 'Retired';
  const area = workspace.areas.find((entry) => entry.id === feature.areaId);
  const parent = feature.parentId ? featureById(workspace, feature.parentId) : undefined;
  const children = childFeatures(workspace, feature.id);
  const isChild = !!feature.parentId;
  const allWork = featureWorkRows(workspace, items, projects, feature.id, true);
  const projectMap = new Map(projects.map((project) => [project.id, project]));
  const isOpen = (task: TaskItem) => {
    if (task.issueType === 'epic') return false;
    if (task.status === 'done' || task.status === 'declined') return false;
    if (task.projectId && projectMap.get(task.projectId)?.status === 'archived') return false;
    return true;
  };
  const openWork = allWork.filter((row) => isOpen(row.task));
  const openBugs = openWork.filter((row) => row.task.issueType === 'bug');
  const workTabRows = featureWorkRows(workspace, items, projects, feature.id, includeChildren);
  const feedback = workspace.opportunities.filter(
    (opportunity) =>
      opportunity.featureIds.some((id) => subtreeIds.has(id)) ||
      opportunity.itemIds.some((itemId) => allWork.some((row) => row.task.id === itemId))
  );
  const relatedReleases = workspace.releases
    .filter((release) => {
      const frozen = release.snapshot?.features ?? [];
      if (frozen.some((entry) => subtreeIds.has(entry.id))) return true;
      if (release.status === 'Planned') {
        return release.itemIds.some((itemId) =>
          (workspace.featureLinks[itemId] ?? []).some((id) => subtreeIds.has(id))
        );
      }
      const ids = release.snapshot?.itemIds ?? release.itemIds;
      return ids.some((itemId) =>
        (workspace.featureLinks[itemId] ?? []).some((id) => subtreeIds.has(id))
      );
    })
    .sort((a, b) => b.plannedDate.localeCompare(a.plannedDate));
  const publishedReleases = relatedReleases.filter((release) => release.status === 'Released');
  const projectIds = Array.from(
    new Set(allWork.map((row) => row.task.projectId).filter((id): id is string => !!id && projectMap.has(id)))
  );
  const metrics = workspace.metrics.filter((metric) => metric.featureId === feature.id);
  const incoming = Object.entries(workspaces)
    .filter(([wsKey, ws]) => wsKey.startsWith(`${viewerId}::`) && ws.productKey === productKey)
    .flatMap(([, ws]) => ws.features)
    .filter((entry) => entry.dependsOn.includes(feature.id));
  const dependencies = feature.dependsOn
    .map((id) => ({ id, found: findFeatureEverywhere(workspaces, viewerId, id) }))
    .filter((entry) => !!entry.found);
  const createdClock = clock;

  const openFeatureLink = (id: string) => {
    const found = findFeatureEverywhere(workspaces, viewerId, id);
    if (!found) return;
    if (found.key === productKey) {
      onOpenFeature(id);
    } else {
      open({ kind: 'product', id: productIdOf(found.key), tab: 'catalog' });
    }
  };

  const removeFeatureLink = (itemId: string) => {
    const allKeys = teams.contexts
      .filter((context): context is { key: ProductKey; name: string; canManage: boolean; archived: boolean } =>
        context.key.startsWith('product:')
      )
      .map((context) => context.key);
    const links = itemLinksAcrossProducts(workspaces, viewerId, allKeys, itemId);
    const remaining = links.featureIds.filter((id) => id !== feature.id);
    useProductWorkStore
      .getState()
      .setItemLinks(viewerId, allKeys, itemId, links.directKeys, remaining);
  };

  return (
    <div className="min-w-0 space-y-4">
      <nav aria-label="Feature path" className="flex min-w-0 flex-wrap items-center gap-1 text-xs text-muted-foreground">
        <button
          type="button"
          className="rounded-sm text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
          onClick={onBack}
        >
          {productName}
        </button>
        <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>{area?.name ?? 'Area'}</span>
        {parent && (
          <>
            <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <button
              type="button"
              className="rounded-sm text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
              onClick={() => onOpenFeature(parent.id)}
            >
              {parent.name}
            </button>
          </>
        )}
      </nav>

      <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <span className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground" aria-hidden="true">
            {feature.parentId ? <GitBranch className="h-4 w-4" /> : <Layers className="h-4 w-4" />}
          </span>
          <div className="min-w-0">
            <h2 className="break-words text-xl font-semibold tracking-[-0.02em] text-foreground">
              {feature.name}
            </h2>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <StageBadge stage={feature.stage} />
              {parent && <span className="text-xs text-muted-foreground">Subfeature of {parent.name}</span>}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {editable && (
            <Button type="button" size="sm" variant="outline" onClick={() => setEditing('edit')}>
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
              Edit feature
            </Button>
          )}
          {editable && !isChild && !retired && (
            <Button type="button" size="sm" onClick={() => setEditing('child')}>
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              New subfeature
            </Button>
          )}
        </div>
      </div>

      {!editable && <ReadOnlyNotice />}

      <div className="flex min-w-0 flex-wrap gap-1 border-b border-border pb-2" role="tablist" aria-label="Feature sections">
        {FEATURE_TABS.map((entry) => (
          <button
            key={entry}
            type="button"
            role="tab"
            aria-selected={activeTab === entry}
            onClick={() => setActiveTab(entry)}
            className={
              activeTab === entry
                ? 'rounded-md bg-secondary px-3 py-1.5 text-[13px] font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40'
                : 'rounded-md px-3 py-1.5 text-[13px] text-muted-foreground outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40'
            }
          >
            {entry}
          </button>
        ))}
      </div>

      {activeTab === 'Overview' && (
        <FeatureOverviewSection
          feature={feature}
          areaName={area?.name}
          children={children}
          isChild={isChild}
          editable={editable}
          retired={retired}
          workspace={workspace}
          openWork={openWork}
          openBugs={openBugs}
          feedbackCount={feedback.length}
          publishedCount={publishedReleases.length}
          projectIds={projectIds}
          projectMap={projectMap}
          metrics={metrics}
          relatedReleases={relatedReleases}
          dependencies={dependencies}
          incoming={incoming}
          getUser={getUser}
          onOpenFeature={onOpenFeature}
          onOpenItem={(id) => open({ kind: 'item', id })}
          onOpenProject={(id) => open({ kind: 'project', id, tab: 'overview' })}
          onSetActiveTab={(next) => setActiveTab(next as FeatureTab)}
          onAddChild={() => setEditing('child')}
          onEdit={() => setEditing('edit')}
          onAddSpec={() => setDocDialog(true)}
          onOpenFeatureLink={openFeatureLink}
          onNavigateInsights={() => onNavigateTab('insights')}
          today={today}
        />
      )}

      {activeTab === 'Work' && (
        <div className="min-w-0 space-y-3">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-3">
              {!isChild && (
                <CheckField
                  label="Include subfeatures"
                  checked={includeChildren}
                  onCheckedChange={setIncludeChildren}
                />
              )}
              <span className="text-xs text-muted-foreground">{countOf(workTabRows.length, 'linked item')}</span>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!editable || retired}
              title={!editable ? 'View only — ask a product manager to edit feature links.' : undefined}
              onClick={() => setLinkDialog(true)}
            >
              <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
              Link existing work
            </Button>
          </div>
          {workTabRows.length === 0 ? (
            <EmptyState
              title="No work linked to this feature"
              description="Link existing visible work or create work from the product's All Work tab."
              action={
                editable && !retired ? (
                  <Button type="button" size="sm" variant="outline" onClick={() => setLinkDialog(true)}>
                    Link existing work
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <div className="min-w-0 divide-y divide-border border-y border-border">
              {workTabRows.map((row) => (
                <div key={row.task.id} className="flex min-w-0 items-start gap-2 px-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <TaskRow
                      task={row.task}
                      project={row.task.projectId ? projectMap.get(row.task.projectId) : undefined}
                      getUser={getUser}
                      onOpen={() => open({ kind: 'item', id: row.task.id })}
                    />
                    <p className="mt-1 truncate text-[11px] text-muted-foreground">
                      {row.featureIds
                        .map((id) => featureById(workspace, id)?.name)
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  </div>
                  {editable && !retired && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 shrink-0 px-2 text-xs"
                      onClick={() => removeFeatureLink(row.task.id)}
                    >
                      Unlink
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {activeTab === 'Feedback' && (
        <Card
          title={`Feedback · ${feedback.length}`}
          aside={
            <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs text-link hover:text-link" onClick={() => onNavigateTab('discovery')}>
              Open discovery
            </Button>
          }
        >
          {feedback.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">No feedback linked to this feature yet.</p>
          ) : (
            <ul className="space-y-2">
              {feedback.map((opportunity) => {
                const status = opportunityStatusFromTeams(workspace, opportunity, teams, items, productKey);
                return (
                  <li key={opportunity.id} className="flex min-w-0 flex-wrap items-start justify-between gap-2 rounded-md border border-border p-2.5">
                    <div className="min-w-0">
                      <p className="text-[13px] font-medium text-foreground">{opportunity.title}</p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {countOf(opportunity.evidence.length, 'signal')} · {opportunity.priority} priority · {opportunity.itemIds.length} linked
                      </p>
                    </div>
                    <Badge tone={status === 'Released' ? 'green' : status === 'Needs relink' ? 'orange' : status === 'In delivery' ? 'blue' : 'gray'}>
                      {status}
                    </Badge>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      )}

      {activeTab === 'Releases' && (
        <Card
          title={`Releases · ${relatedReleases.length}`}
          aside={
            <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs text-link hover:text-link" onClick={() => onNavigateTab('releases')}>
              Plan in Releases
            </Button>
          }
        >
          {relatedReleases.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">No releases include this feature yet.</p>
          ) : (
            <ul className="space-y-2">
              {relatedReleases.map((release) => (
                <li key={release.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-border p-2.5">
                  <div className="min-w-0">
                    <p className="truncate text-[13px] font-medium text-foreground">
                      {release.snapshot?.name ?? release.name}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {formatDate(release.plannedDate)} · {release.itemIds.length} work items
                    </p>
                  </div>
                  <Badge tone={release.status === 'Released' ? 'green' : 'purple'}>{release.status}</Badge>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}

      {activeTab === 'Metrics' && (
        <Card
          title={`Metrics · ${metrics.length}`}
          aside={
            <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs text-link hover:text-link" onClick={() => onNavigateTab('insights')}>
              Open insights
            </Button>
          }
        >
          {metrics.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">
              No metrics for this feature yet. Add one from Insights.
            </p>
          ) : (
            <div className="space-y-3">
              {metrics.map((metric) => {
                const latest = latestObservation(metric);
                const bar = latest ? progressBarWidth(metric, latest.value) : null;
                const reached = latest ? targetReached(metric, latest.value) : false;
                const status = metricStatus(metric, today);
                return (
                  <div key={metric.id} className="min-w-0 rounded-md border border-border p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-[13px] font-medium text-foreground">{metric.name}</p>
                      <Badge tone={status === 'Met' ? 'green' : status === 'Missed' ? 'orange' : 'gray'}>
                        {status}
                      </Badge>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Baseline {formatMetricValue(metric, metric.baseline)} · Target {formatMetricValue(metric, metric.target)}
                    </p>
                    {latest ? (
                      <>
                        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                          <div
                            className="h-full rounded-full bg-primary"
                            style={{ width: `${bar ?? (reached ? 100 : 0)}%` }}
                          />
                        </div>
                        <p className="mt-1 text-xs text-foreground">
                          {formatMetricValue(metric, latest.value)}
                          {formatRelativeProgress(metric, latest.value) ? ` · ${formatRelativeProgress(metric, latest.value)} of gap` : ''}
                        </p>
                      </>
                    ) : (
                      <p className="mt-1 text-xs text-muted-foreground">Pending · no observations yet</p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </Card>
      )}

      {activeTab === 'Decisions' && (
        <FeatureDecisionsSection
          feature={feature}
          editable={editable}
          retired={retired}
          currentUser={currentUser}
          getUser={getUser}
          onAddSpec={() => setDocDialog(true)}
          onAddDecision={() => setDecisionDialog(true)}
        />
      )}
      {editing && (
        <FeatureEditorDialog
          {...props}
          dialogOpen={!!editing}
          onClose={() => setEditing(null)}
          editing={editing === 'edit' ? feature : undefined}
          defaultAreaId={feature.areaId}
          defaultParentId={editing === 'child' ? feature.id : undefined}
        />
      )}

      {linkDialog && (
        <LinkWorkDialog
          {...props}
          dialogOpen={linkDialog}
          onClose={() => setLinkDialog(false)}
          feature={feature}
          onOpenItem={(id) => open({ kind: 'item', id })}
        />
      )}

      {docDialog && (
        <DocDialog
          dialogOpen={docDialog}
          onClose={() => setDocDialog(false)}
          onSave={(input) =>
            useProductWorkStore
              .getState()
              .addFeatureDocument(viewerId, productKey, feature.id, input, currentUser.id, createdClock)
          }
        />
      )}

      {decisionDialog && (
        <DecisionDialog
          dialogOpen={decisionDialog}
          onClose={() => setDecisionDialog(false)}
          decisions={feature.decisions}
          onSave={(input) =>
            useProductWorkStore
              .getState()
              .addFeatureDecision(viewerId, productKey, feature.id, input, currentUser.id, createdClock)
          }
        />
      )}
    </div>
  );
};
