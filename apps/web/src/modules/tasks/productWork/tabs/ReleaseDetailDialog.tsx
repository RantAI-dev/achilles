import React, { useMemo, useState } from 'react';
import { ArrowUpRight, Pencil, Rocket } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import { deriveReleaseFeatureIds, reviewRelease } from '../model/release';
import type { ReleaseVisibility } from '../model/release';
import { featureById } from '../model/catalog';
import { hasMembershipReasons, reasonsForTask } from '../model/membership';
import {
  formatMetricValue,
  formatRelativeProgress,
  latestObservation,
  metricStatus,
} from '../model/insights';
import { releaseBlockers } from '../model/release';
import { useProductWorkStore } from '../store';
import {
  Badge,
  Card,
  DialogFooter,
  ErrorText,
  ReadOnlyNotice,
  TextField,
  formatDate,
} from '../ui/shared';
import type { TabBase } from '../ui/types';

export const ReleaseDetailDialog: React.FC<
  TabBase & {
    releaseId: string;
    onClose: () => void;
    onEdit: (releaseId: string) => void;
    onNavigateTab: (tab: string) => void;
  }
> = (props) => {
  const {
    releaseId,
    onClose,
    onEdit,
    onNavigateTab,
    productKey,
    workspace,
    canManage,
    archived,
    teams,
    items,
    projects,
    users,
    currentUser,
    open,
    clock,
    today,
    getUser,
    viewerId,
  } = props;
  const release = workspace.releases.find((entry) => entry.id === releaseId);
  const [reviewedToken, setReviewedToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [correction, setCorrection] = useState('');
  const [showCorrection, setShowCorrection] = useState(false);
  const visibility: ReleaseVisibility = useMemo(() => {
    const visible = new Map(items.map((item) => [item.id, item]));
    return {
      items,
      projects,
      isMember: (itemId) => {
        const task = visible.get(itemId);
        if (!task) return false;
        return hasMembershipReasons(reasonsForTask(workspace, teams, productKey, task));
      },
    };
  }, [items, projects, workspace, teams, productKey]);
  const review = useMemo(
    () => (release ? reviewRelease(workspace, release.id, visibility) : null),
    [workspace, release, visibility]
  );

  if (!release || !review) {
    return (
      <Dialog open onOpenChange={(next) => !next && onClose()}>
        <DialogContent title="Release">
          <div className="space-y-3 px-5 py-4">
            <p className="text-[13px] text-muted-foreground">This release is no longer available.</p>
            <Button type="button" size="sm" variant="outline" onClick={onClose}>
              Close
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    );
  }

  const published = release.status === 'Released';
  const snapshot = release.snapshot;
  const visibleItems = new Map(items.map((item) => [item.id, item]));
  const projectMap = new Map(projects.map((project) => [project.id, project]));
  const blockers = published ? [] : releaseBlockers(workspace, release, visibility);
  const stale = !!reviewedToken && reviewedToken !== review.token;
  const canConfirm =
    !published &&
    canManage &&
    !archived &&
    blockers.length === 0 &&
    reviewedToken === review.token &&
    !stale;
  const featureList = published
    ? snapshot?.features ?? []
    : deriveReleaseFeatureIds(workspace, release.itemIds)
        .map((id) => featureById(workspace, id))
        .filter((feature): feature is NonNullable<typeof feature> => !!feature)
        .map((feature) => ({ id: feature.id, name: feature.name }));
  const relatedFeedback = published
    ? snapshot?.feedback ?? []
    : workspace.opportunities
        .filter(
          (opportunity) =>
            opportunity.itemIds.some((id) => release.itemIds.includes(id)) ||
            opportunity.featureIds.some((id) => featureList.some((feature) => feature.id === id))
        )
        .map((opportunity) => ({ id: opportunity.id, title: opportunity.title }));
  const results = workspace.metrics.filter((metric) => metric.releaseId === release.id);
  const lead = users.find((user) => user.id === release.ownerId);

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent title="Release" className="max-w-3xl">
        <div className="max-h-[76vh] space-y-4 overflow-y-auto px-5 py-4">
          <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge tone={published ? 'green' : 'purple'}>{release.status}</Badge>
                {published && <span className="text-[11px] text-muted-foreground">Read-only snapshot</span>}
              </div>
              <h2 className="mt-1.5 break-words text-xl font-semibold tracking-[-0.02em] text-foreground">
                {snapshot?.name ?? release.name}
              </h2>
              <p className="mt-1 text-xs text-muted-foreground">
                {published ? formatDate(snapshot?.plannedDate ?? release.plannedDate) : formatDate(release.plannedDate)}
                {' · '}Lead {lead?.name ?? 'Unassigned'}
                {snapshot ? ` · Released ${formatDate(snapshot.releasedAt)}` : ''}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              {!published && canManage && !archived && (
                <Button type="button" size="sm" variant="outline" onClick={() => onEdit(release.id)}>
                  <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                  Edit release
                </Button>
              )}
              {published && canManage && !archived && (
                <Button type="button" size="sm" variant="outline" onClick={() => setShowCorrection((value) => !value)}>
                  Record correction
                </Button>
              )}
            </div>
          </div>

          <p className="whitespace-pre-wrap text-[13px] text-foreground">
            {snapshot?.notes || release.notes || 'No release notes.'}
          </p>

          {published && (
            <ReadOnlyNotice>
              Released versions are read-only. Rename, unlink and archive do not change this snapshot. Record a
              correction or a new release that references the original version.
            </ReadOnlyNotice>
          )}
          {!published && !canManage && <ReadOnlyNotice />}

          {!published && (
            <div className="space-y-2 rounded-md border border-border p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-[13px] font-semibold text-foreground">Review</h3>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!canManage || archived}
                  onClick={() => {
                    setReviewedToken(review.token);
                    setError(null);
                  }}
                >
                  Review release
                </Button>
              </div>
              {blockers.length === 0 ? (
                <p className="rounded-md border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200">
                  Ready for review. All selected work is complete and still in product scope.
                </p>
              ) : (
                <div className="rounded-md border border-orange-500/35 bg-orange-500/10 px-3 py-2">
                  <p className="text-xs font-medium text-orange-800 dark:text-orange-200">
                    Release blocked
                  </p>
                  <ul className="mt-1.5 space-y-1 text-xs text-orange-800 dark:text-orange-200">
                    {blockers.map((blocker, index) => (
                      <li key={`${blocker.itemId}-${index}`}>
                        {blocker.visible ? blocker.title : 'Restricted or unavailable item'} · {blocker.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {stale && (
                <p role="alert" className="rounded-md border border-orange-500/35 bg-orange-500/10 px-3 py-2 text-xs text-orange-800 dark:text-orange-200">
                  The release scope or linked work changed after review. Review the release again before confirming.
                </p>
              )}
              {reviewedToken === review.token && blockers.length === 0 && !stale && (
                <p className="text-xs text-muted-foreground">
                  Review checked scope, completion, child work, dependencies and access.
                </p>
              )}
            </div>
          )}

          {showCorrection && published && (
            <div className="space-y-2 rounded-md border border-border bg-muted/20 p-3">
              <TextField
                label="Correction note"
                value={correction}
                onChange={setCorrection}
                textarea
                placeholder="Describe what needs correcting after release."
              />
              <div className="flex justify-end gap-2">
                <Button type="button" size="sm" variant="ghost" onClick={() => setShowCorrection(false)}>
                  Cancel
                </Button>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    const message = useProductWorkStore
                      .getState()
                      .recordCorrection(viewerId, productKey, release.id, correction, currentUser.id, clock);
                    if (message) {
                      setError(message);
                      return;
                    }
                    setCorrection('');
                    setShowCorrection(false);
                    setError(null);
                  }}
                >
                  Save correction
                </Button>
              </div>
            </div>
          )}
          <ErrorText>{error}</ErrorText>

          <Card title={`Features · ${featureList.length}`}>
            {featureList.length === 0 ? (
              <p className="text-[13px] text-muted-foreground">No linked features in this scope.</p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {featureList.map((feature) => (
                  <Badge key={feature.id} tone="purple">
                    {published ? `${feature.name} · at release` : feature.name}
                  </Badge>
                ))}
              </div>
            )}
          </Card>

          <Card title={`Scope · ${published ? snapshot?.itemIds.length ?? release.itemIds.length : release.itemIds.length}`}>
            {published && snapshot ? (
              <ol className="space-y-1.5">
                {snapshot.items.map((entry) => {
                  const visible = visibleItems.get(entry.id);
                  const projectVisible = entry.projectId ? projectMap.get(entry.projectId) : undefined;
                  return (
                    <li key={entry.id} className="min-w-0 rounded-md border border-border px-2.5 py-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        {visible ? (
                          <button
                            type="button"
                            onClick={() => open({ kind: 'item', id: entry.id })}
                            className="min-w-0 flex-1 truncate text-left text-[13px] text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
                          >
                            {visible.key ? `${visible.key} · ` : ''}
                            {entry.title}
                          </button>
                        ) : (
                          <span className="min-w-0 flex-1 text-[13px] text-muted-foreground">
                            Restricted or unavailable item
                          </span>
                        )}
                        <Badge tone="green">Delivered</Badge>
                        <span className="text-[11px] text-muted-foreground">v{entry.version}</span>
                      </div>
                      <p className="mt-1 text-[11px] text-muted-foreground">
                        {entry.projectId
                          ? projectVisible
                            ? `Project · ${entry.projectName ?? projectVisible.name}`
                            : 'Project restricted'
                          : 'No project'}
                        {entry.featureNames.length ? ` · ${entry.featureNames.join(', ')}` : ''}
                      </p>
                      {!visible && <p className="mt-1 text-[11px] text-muted-foreground">Snapshot title is hidden without current item access.</p>}
                    </li>
                  );
                })}
              </ol>
            ) : (
              <ul className="space-y-1.5">
                {release.itemIds.map((itemId) => {
                  const item = visibleItems.get(itemId);
                  if (!item) {
                    return (
                      <li key={itemId} className="rounded-md border border-dashed border-border px-2.5 py-2 text-xs text-muted-foreground">
                        Restricted or unavailable item
                      </li>
                    );
                  }
                  const project = item.projectId ? projectMap.get(item.projectId) : undefined;
                  const linkedFeatures = (workspace.featureLinks[item.id] ?? [])
                    .map((id) => featureById(workspace, id)?.name)
                    .filter((name): name is string => !!name);
                  return (
                    <li key={itemId} className="min-w-0 rounded-md border border-border px-2.5 py-2">
                      <button
                        type="button"
                        onClick={() => open({ kind: 'item', id: item.id })}
                        className="flex min-w-0 w-full items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">
                          {item.key ? `${item.key} · ` : ''}
                          {item.title}
                        </span>
                        <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                      </button>
                      <p className="mt-1 text-[11px] text-muted-foreground">
                        {project ? `Project · ${project.name}` : 'No project'}
                        {linkedFeatures.length ? ` · ${linkedFeatures.join(', ')}` : ''}
                      </p>
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>

          <Card title={`Feedback · ${relatedFeedback.length}`}>
            {relatedFeedback.length === 0 ? (
              <p className="text-[13px] text-muted-foreground">No feedback fully covered by this scope.</p>
            ) : (
              <ul className="space-y-1">
                {relatedFeedback.map((entry) => (
                  <li key={entry.id} className="truncate text-[13px] text-foreground">
                    {entry.title}
                  </li>
                ))}
              </ul>
            )}
          </Card>

          {published && results.length > 0 && (
            <Card
              title="Results"
              aside={
                <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs text-link hover:text-link" onClick={() => onNavigateTab('insights')}>
                  View insights
                </Button>
              }
            >
              <ul className="space-y-2">
                {results.map((metric) => {
                  const latest = latestObservation(metric);
                  return (
                    <li key={metric.id} className="min-w-0 rounded-md border border-border p-2.5">
                      <p className="text-[13px] font-medium text-foreground">{metric.name}</p>
                      <p className="text-xs text-muted-foreground">
                        {latest
                          ? `${formatMetricValue(metric, latest.value)} · ${formatRelativeProgress(metric, latest.value) ?? 'absolute only'} · ${metricStatus(metric, today)}`
                          : 'Pending · no observations yet'}
                      </p>
                    </li>
                  );
                })}
              </ul>
            </Card>
          )}

          {published && release.corrections.length > 0 && (
            <Card title="Corrections">
              <ul className="space-y-2">
                {release.corrections.map((entry) => (
                  <li key={entry.id} className="min-w-0 rounded-md border border-border p-2.5">
                    <p className="whitespace-pre-wrap text-[13px] text-foreground">{entry.note}</p>
                    <p className="mt-1 text-[11px] text-muted-foreground">
                      {getUser(entry.actorId).name} · {formatDate(entry.at)}
                    </p>
                  </li>
                ))}
              </ul>
            </Card>
          )}

          <Card title="Immutable history">
            <ul className="space-y-1.5">
              {release.history.map((entry) => (
                <li key={entry.id} className="text-xs text-muted-foreground">
                  <span className="text-foreground">{entry.text}</span> · {getUser(entry.actorId).name} ·{' '}
                  {formatDate(entry.at)}
                </li>
              ))}
            </ul>
          </Card>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Close
          </Button>
          {!published && (
            <Button
              type="button"
              disabled={!canConfirm}
              title={
                !canManage || archived
                  ? 'View only — ask a product manager to confirm releases.'
                  : blockers.length
                    ? 'Resolve release blockers before confirming.'
                    : !reviewedToken || stale
                      ? 'Review the release before confirming.'
                      : undefined
              }
              onClick={() => {
                setError(null);
                const message = useProductWorkStore.getState().confirmReleaseFor(
                  viewerId,
                  productKey,
                  release.id,
                  {
                    ...visibility,
                    actorId: currentUser.id,
                    now: clock,
                    token: reviewedToken ?? undefined,
                  }
                );
                if (message) {
                  setError(message);
                  return;
                }
                setReviewedToken(null);
              }}
            >
              <Rocket className="h-3.5 w-3.5" aria-hidden="true" />
              Confirm release
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
