import React, { useState } from 'react';
import { ArrowUpRight, Plus, Rocket } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import { opportunityStatusFromTeams, partialDeliveries } from '../model/discovery';
import { featureById } from '../model/catalog';
import { useProductWorkStore } from '../store';
import {
  Badge,
  Card,
  DialogFooter,
  ErrorText,
  PRIORITY_TONE,
  ReadOnlyNotice,
  formatDate,
} from '../ui/shared';
import type { TabBase } from '../ui/types';

import {
  PriorityForm,
  NewWorkForm,
  PlanProjectForm,
  EvidenceForm,
} from './FeedbackForms';
import { countOf } from '../../serverWork/items/labels';

type Panel = 'priority' | 'project' | 'evidence' | 'work' | null;

export const FeedbackDetailDialog: React.FC<
  TabBase & {
    opportunityId: string;
    onClose: () => void;
    onOpenFeature: (id: string) => void;
    onNavigateTab: (tab: string) => void;
  }
> = (props) => {
  const {
    opportunityId,
    onClose,
    onOpenFeature,
    onNavigateTab,
    productKey,
    workspace,
    canManage,
    archived,
    teams,
    items,
    projects,
    currentUser,
    getUser,
    viewerId,
    open,
    clock,
    productName,
  } = props;
  const opportunity = workspace.opportunities.find((entry) => entry.id === opportunityId);
  const [panel, setPanel] = useState<Panel>(null);
  const [error, setError] = useState<string | null>(null);
  if (!opportunity) {
    return (
      <Dialog open onOpenChange={(next) => !next && onClose()}>
        <DialogContent title="Feedback">
          <div className="space-y-3 px-5 py-4">
            <p className="text-[13px] text-muted-foreground">
              This opportunity is no longer available in {productName}.
            </p>
            <Button type="button" size="sm" variant="outline" onClick={onClose}>
              Close
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    );
  }

  const status = opportunityStatusFromTeams(workspace, opportunity, teams, items, productKey);
  const locked = status === 'Released';
  const editable = canManage && !archived && !locked;
  const visibleItems = new Map(items.map((item) => [item.id, item]));
  const projectMap = new Map(projects.map((project) => [project.id, project]));
  const lostIds = opportunity.itemIds.filter((id) => !visibleItems.has(id));
  const shipped = workspace.releases.find(
    (release) => release.id === opportunity.resolvedReleaseId && release.status === 'Released'
  );
  const prior = partialDeliveries(workspace, opportunity);
  const relatedReleases = [...prior, ...(shipped ? [shipped] : [])];
  const resolvedFeatureNames = opportunity.featureIds
    .map((id) => featureById(workspace, id))
    .filter((feature): feature is NonNullable<typeof feature> => !!feature);

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent title="Feedback" className="max-w-3xl">
        <div className="max-h-[76vh] space-y-4 overflow-y-auto px-5 py-4">
          <div className="min-w-0">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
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
              <Badge tone={PRIORITY_TONE[opportunity.priority]}>{opportunity.priority} priority</Badge>
              <span className="text-xs text-muted-foreground">{productName}</span>
            </div>
            <h2 className="mt-2 break-words text-xl font-semibold tracking-[-0.02em] text-foreground">
              {opportunity.title}
            </h2>
            <p className="mt-1 whitespace-pre-wrap text-[13px] text-muted-foreground">
              {opportunity.problem}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              Source · {opportunity.source} · Owner {getUser(opportunity.ownerId).name}
              {opportunity.targetDate ? ` · Target ${formatDate(opportunity.targetDate)}` : ''}
            </p>
          </div>

          {locked && (
            <ReadOnlyNotice>
              Released. The required list is locked and linked to the version that completed it. Start a follow-up
              feedback or a new release to change scope.
            </ReadOnlyNotice>
          )}
          {!editable && !locked && <ReadOnlyNotice />}

          {lostIds.length > 0 && (
            <div role="alert" className="rounded-md border border-orange-500/35 bg-orange-500/10 px-3 py-2 text-xs text-orange-800 dark:text-orange-200">
              Outside product scope. A required item lost its contribution to this product before release. Restore its
              product or feature link, or revise the delivery list. Missing items are never counted as done.
            </div>
          )}

          {editable && (
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="outline" onClick={() => setPanel(panel === 'priority' ? null : 'priority')}>
                Prioritize and link
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={() => setPanel(panel === 'work' ? null : 'work')}>
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                New work
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={() => setPanel(panel === 'project' ? null : 'project')}>
                Plan a project
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={() => setPanel(panel === 'evidence' ? null : 'evidence')}>
                Add evidence
              </Button>
            </div>
          )}

          {panel === 'priority' && (
            <PriorityForm
              {...props}
              opportunity={opportunity}
              onDone={() => {
                setPanel(null);
                setError(null);
              }}
              onError={setError}
            />
          )}
          {panel === 'work' && (
            <NewWorkForm
              {...props}
              opportunity={opportunity}
              onDone={() => {
                setPanel(null);
                setError(null);
              }}
              onError={setError}
            />
          )}
          {panel === 'project' && (
            <PlanProjectForm
              opportunity={opportunity}
              visibleProjects={projects.filter((project) => project.status !== 'archived')}
              linkedProjectIds={teams.productProjects(productKey) ?? []}
              onSave={(projectId, approve) => {
                const message = useProductWorkStore
                  .getState()
                  .planOpportunityProject(
                    viewerId,
                    productKey,
                    opportunity.id,
                    teams,
                    projectId,
                    approve,
                    currentUser.id,
                    clock
                  );
                if (message) {
                  setError(message);
                  return;
                }
                setPanel(null);
                setError(null);
              }}
            />
          )}
          {panel === 'evidence' && (
            <EvidenceForm
              onSave={(input) => {
                const message = useProductWorkStore
                  .getState()
                  .addEvidence(viewerId, productKey, opportunity.id, input, currentUser.id, clock);
                if (message) {
                  setError(message);
                  return;
                }
                setPanel(null);
                setError(null);
              }}
            />
          )}
          <ErrorText>{error}</ErrorText>

          <Card title={`Evidence · ${countOf(opportunity.evidence.length, 'signal')}`}>
            {opportunity.evidence.length === 0 ? (
              <p className="text-[13px] text-muted-foreground">No evidence recorded yet.</p>
            ) : (
              <ul className="space-y-2">
                {opportunity.evidence.map((entry) => (
                  <li key={entry.id} className="min-w-0 rounded-md border border-border p-2.5">
                    <p className="whitespace-pre-wrap text-[13px] text-foreground">{entry.quote}</p>
                    <p className="mt-1 text-[11px] text-muted-foreground">
                      {entry.sender} · {entry.sourceKind} / {entry.sourceId} · {formatDate(entry.recordedAt)}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          {resolvedFeatureNames.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {resolvedFeatureNames.map((feature) => (
                <button
                  key={feature.id}
                  type="button"
                  onClick={() => onOpenFeature(feature.id)}
                  className="rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <Badge tone="purple">{`Feature · ${feature.name}`}</Badge>
                </button>
              ))}
            </div>
          )}

          <Card
            title={`Delivery · ${countOf(opportunity.itemIds.length, 'required item')}`}
            aside={
              editable ? (
                <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs text-link hover:text-link" onClick={() => setPanel('work')}>
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  New work
                </Button>
              ) : undefined
            }
          >
            {opportunity.itemIds.length === 0 ? (
              <p className="text-[13px] text-muted-foreground">
                Link the work that would resolve this request. Project links give planning context; required items decide delivery.
              </p>
            ) : (
              <ul className="space-y-1">
                {opportunity.itemIds.map((itemId) => {
                  const task = visibleItems.get(itemId);
                  if (!task) {
                    return (
                      <li key={itemId} className="rounded-md border border-dashed border-border px-2.5 py-1.5 text-xs text-muted-foreground">
                        Restricted or unavailable item
                      </li>
                    );
                  }
                  return (
                    <li key={itemId}>
                      <button
                        type="button"
                        onClick={() => open({ kind: 'item', id: task.id })}
                        className="flex min-w-0 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left outline-none hover:bg-hover/70 focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{task.key ?? '—'}</span>
                        <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">{task.title}</span>
                        <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>

          <Card title={`Projects · ${opportunity.projectIds.length}`}>
            {opportunity.projectIds.length === 0 ? (
              <p className="text-[13px] text-muted-foreground">No project context linked.</p>
            ) : (
              <ul className="space-y-1">
                {opportunity.projectIds.map((projectId) => {
                  const project = projectMap.get(projectId);
                  if (!project) {
                    return (
                      <li key={projectId} className="px-2 py-1 text-xs text-muted-foreground">
                        Restricted project
                      </li>
                    );
                  }
                  return (
                    <li key={projectId}>
                      <button
                        type="button"
                        onClick={() => open({ kind: 'project', id: project.id, tab: 'overview' })}
                        className="flex min-w-0 w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left outline-none hover:bg-hover/70 focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        <span className="truncate text-[13px] text-foreground">{project.name}</span>
                        <span className="text-[11px] text-muted-foreground">{project.key}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>

          {relatedReleases.length > 0 && (
            <Card
              title="Release history"
              aside={
                <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs text-link hover:text-link" onClick={() => onNavigateTab('releases')}>
                  Open releases
                </Button>
              }
            >
              <ol className="space-y-2">
                {relatedReleases.map((release) => {
                  const frozen = release.snapshot;
                  const contributions = (frozen?.items ?? [])
                    .filter((entry) => opportunity.itemIds.includes(entry.id))
                    .map((entry) => {
                      const visible = visibleItems.has(entry.id);
                      return visible ? entry.title : 'Restricted contribution';
                    });
                  return (
                    <li key={release.id} className="flex min-w-0 gap-2">
                      <Rocket className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <div className="min-w-0">
                        <p className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-foreground">
                          {frozen?.name ?? release.name}
                          {release.id === shipped?.id && <Badge tone="green">Released</Badge>}
                          {release.id !== shipped?.id && <Badge tone="blue">Partial delivery</Badge>}
                        </p>
                        <p className="text-[11px] text-muted-foreground">
                          {formatDate(release.releasedAt ?? release.plannedDate)}
                          {contributions.length ? ` · ${contributions.join(', ')}` : ''}
                        </p>
                      </div>
                    </li>
                  );
                })}
              </ol>
            </Card>
          )}
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
