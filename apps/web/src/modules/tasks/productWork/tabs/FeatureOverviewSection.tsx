import React from 'react';
import { FileText, GitBranch, Pencil, Plus } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import type { TaskProject, UserProfile } from '../../../../types/achilles';
import type { Feature, ProductWorkspaceState } from '../model/types';
import { featureById } from '../model/catalog';
import type { FeatureWorkRow } from '../model/membership';
import {
  formatMetricValue,
  latestObservation,
  metricStatus,
} from '../model/insights';
import {
  Badge,
  Card,
  KeyValue,
  PersonLabel,
  StageBadge,
  formatDate,
} from '../ui/shared';
import { TaskRow } from './FeatureDialogs';

export const FeatureOverviewSection: React.FC<{
  feature: Feature;
  areaName?: string;
  children: Feature[];
  isChild: boolean;
  editable: boolean;
  retired: boolean;
  workspace: ProductWorkspaceState;
  openWork: FeatureWorkRow[];
  openBugs: FeatureWorkRow[];
  feedbackCount: number;
  publishedCount: number;
  projectIds: string[];
  projectMap: Map<string, TaskProject>;
  metrics: ProductWorkspaceState['metrics'];
  relatedReleases: ProductWorkspaceState['releases'];
  dependencies: Array<{ id: string; found?: { feature: Feature } }>;
  incoming: Feature[];
  getUser: (id: string) => UserProfile;
  onOpenFeature: (id: string) => void;
  onOpenItem: (id: string) => void;
  onOpenProject: (id: string) => void;
  onSetActiveTab: (tab: string) => void;
  onAddChild: () => void;
  onEdit: () => void;
  onAddSpec: () => void;
  onOpenFeatureLink: (id: string) => void;
  onNavigateInsights: () => void;
  today: string;
}> = ({
  feature,
  areaName,
  children,
  isChild,
  editable,
  retired,
  workspace,
  openWork,
  openBugs,
  feedbackCount,
  publishedCount,
  projectIds,
  projectMap,
  metrics,
  relatedReleases,
  dependencies,
  incoming,
  getUser,
  onOpenFeature,
  onOpenItem,
  onOpenProject,
  onSetActiveTab,
  onAddChild,
  onEdit,
  onAddSpec,
  onOpenFeatureLink,
  onNavigateInsights,
  today,
}) => (
  <div className="grid min-w-0 gap-x-8 gap-y-5 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
    <div className="min-w-0 space-y-4">
      <Card title="Purpose">
        <p className="text-[13px] leading-relaxed text-foreground">
          {feature.summary || 'No description yet.'}
        </p>
      </Card>

      {!isChild && (
        <Card
          title="Subfeatures"
          aside={
            editable && !retired ? (
              <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs text-link hover:text-link" onClick={onAddChild}>
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                Add
              </Button>
            ) : undefined
          }
        >
          {children.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">No subfeatures yet.</p>
          ) : (
            <ul className="space-y-1">
              {children.map((child) => (
                <li key={child.id}>
                  <button
                    type="button"
                    onClick={() => onOpenFeature(child.id)}
                    className="flex min-w-0 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left outline-none hover:bg-hover/70 focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <GitBranch className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">{child.name}</span>
                    <StageBadge stage={child.stage} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}

      <Card
        title="Delivery"
        aside={
          <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs text-link hover:text-link" onClick={() => onSetActiveTab('Work')}>
            View work
          </Button>
        }
      >
        <div className="mb-3 grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-4">
          {[
            [openWork.length, 'Open items', 'Work'],
            [openBugs.length, 'Open bugs', 'Work'],
            [feedbackCount, 'Feedback', 'Feedback'],
            [publishedCount, 'Releases', 'Releases'],
          ].map(([count, label, nextTab]) => (
            <button
              key={label as string}
              type="button"
              onClick={() => onSetActiveTab(nextTab as string)}
              className="-mx-2 min-w-0 rounded-md px-2 py-1.5 text-left outline-none cursor-pointer hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <span className="block text-xl font-semibold tabular-nums text-foreground">{count}</span>
              <span className="block truncate text-xs text-fg-3">{label}</span>
            </button>
          ))}
        </div>
        {openWork.slice(0, 3).map((row) => (
          <TaskRow
            key={row.task.id}
            task={row.task}
            project={row.task.projectId ? projectMap.get(row.task.projectId) : undefined}
            getUser={getUser}
            onOpen={() => onOpenItem(row.task.id)}
          />
        ))}
        {openWork.length === 0 && <p className="text-[13px] text-muted-foreground">No open work linked.</p>}
      </Card>

      <Card title="Projects">
        {projectIds.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">No linked project work.</p>
        ) : (
          <ul className="space-y-1">
            {projectIds.map((id) => {
              const project = projectMap.get(id)!;
              return (
                <li key={id}>
                  <button
                    type="button"
                    onClick={() => onOpenProject(id)}
                    className="flex min-w-0 w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left outline-none hover:bg-hover/70 focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <span className="truncate text-[13px] text-foreground">{project.name}</span>
                    <span className="shrink-0 text-[11px] text-muted-foreground">{project.key}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      <Card
        title="Specifications"
        aside={
          editable && !retired ? (
            <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs text-link hover:text-link" onClick={onAddSpec}>
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Add spec
            </Button>
          ) : undefined
        }
      >
        {feature.documents.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">No specifications linked.</p>
        ) : (
          <ul className="space-y-2">
            {feature.documents.map((doc) => (
              <li key={doc.id} className="min-w-0">
                <p className="flex items-center gap-1.5 text-[13px] font-medium text-foreground">
                  <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  {doc.title}
                </p>
                <p className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground">{doc.reference}</p>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>

    <div className="min-w-0 space-y-4 lg:border-l lg:border-border lg:pl-8">
      <Card title="Feature details">
        <dl>
          <KeyValue label="Owner"><PersonLabel user={getUser(feature.ownerId)} /></KeyValue>
          <KeyValue label="Area">{areaName ?? '—'}</KeyValue>
          <KeyValue label="Stage"><StageBadge stage={feature.stage} /></KeyValue>
          {feature.stage === 'Deprecated' && (
            <>
              <KeyValue label="Effective">{formatDate(feature.effectiveDate)}</KeyValue>
              {feature.replacementId && (
                <KeyValue label="Replacement">
                  {featureById(workspace, feature.replacementId)?.name ?? 'Replacement feature'}
                </KeyValue>
              )}
              {feature.migrationNote && <KeyValue label="Migration">{feature.migrationNote}</KeyValue>}
            </>
          )}
        </dl>
      </Card>

      <Card
        title="Releases"
        aside={
          <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs text-link hover:text-link" onClick={() => onSetActiveTab('Releases')}>
            History
          </Button>
        }
      >
        {relatedReleases.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">No releases yet.</p>
        ) : (
          <ul className="space-y-1.5">
            {relatedReleases.slice(0, 3).map((release) => (
              <li key={release.id} className="flex min-w-0 items-center justify-between gap-2 text-[13px]">
                <span className="min-w-0 truncate">{release.name}</span>
                <Badge tone={release.status === 'Released' ? 'green' : 'purple'}>{release.status}</Badge>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card
        title="Depends on"
        aside={
          editable ? (
            <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs text-link hover:text-link" onClick={onEdit}>
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
              Edit
            </Button>
          ) : undefined
        }
      >
        {dependencies.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">No feature dependencies.</p>
        ) : (
          <ul className="space-y-1">
            {dependencies.map((entry) => (
              <li key={entry.id}>
                <button
                  type="button"
                  onClick={() => onOpenFeatureLink(entry.id)}
                  className="flex min-w-0 w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left outline-none hover:bg-hover/70 focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <span className="truncate text-[13px] text-foreground">{entry.found?.feature.name}</span>
                  <StageBadge stage={entry.found!.feature.stage} />
                </button>
              </li>
            ))}
          </ul>
        )}
        {incoming.length > 0 && (
          <>
            <h3 className="mb-1 mt-3 text-xs font-medium text-fg-2">Required by</h3>
            <ul className="space-y-1">
              {incoming.map((entry) => (
                <li key={entry.id}>
                  <button
                    type="button"
                    onClick={() => onOpenFeatureLink(entry.id)}
                    className="flex min-w-0 w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left outline-none hover:bg-hover/70 focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <span className="truncate text-[13px] text-foreground">{entry.name}</span>
                    <StageBadge stage={entry.stage} />
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </Card>

      {metrics.length > 0 && (
        <Card title="Latest result">
          {metrics.map((metric) => {
            const latest = latestObservation(metric);
            return (
              <div key={metric.id} className="space-y-1 py-1 text-[13px]">
                <p className="font-medium text-foreground">{metric.name}</p>
                <p className="text-xs text-muted-foreground">
                  {latest
                    ? `${formatMetricValue(metric, latest.value)} · ${metricStatus(metric, today)}`
                    : 'No observations yet · Pending'}
                </p>
              </div>
            );
          })}
          <Button type="button" variant="ghost" size="sm" className="mt-2 h-7 px-2 text-xs" onClick={onNavigateInsights}>
            Open insights
          </Button>
        </Card>
      )}
    </div>
  </div>
);
