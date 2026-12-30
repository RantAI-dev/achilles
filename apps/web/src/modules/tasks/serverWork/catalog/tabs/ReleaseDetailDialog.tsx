import { useEffect, useMemo, useState } from 'react';
import { Rocket } from 'lucide-react';
import { Button } from '../../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../../components/ui/dialog';
import { formatUserFacingError, isApiError, isRefused } from '../../../../../api/errors';
import type { WorkProduct } from '../../../../../api/clients/work/contexts';
import type { ReleaseDetail, ReleaseReview } from '../client';
import type { UserProfile } from '../../../../../types/achilles';
import {
  useCatalogApi,
  useIdempotencyKey,
  useProductWorkQuery,
} from '../data';
import { statusLabel } from '../../items/labels';
import type { ServerNavigation } from '../../contract';
import { canManageProductCandidate, findUser, useDirectoryIdentity } from '../../contexts/identity';
import {
  Badge,
  EmptyState,
  InlineAlert,
  KeyValue,
  LoadingState,
  ReadOnlyNotice,
  STAGE_LABEL,
  StatusNote,
  dialogContentClass,
  formatOn,
  formatTimestamp,
} from '../ui';
import { useNameLabel } from '../../unknownName';

export function ReleaseDetailDialog({
  product,
  release,
  open,
  onClose,
  onEdit,
}: {
  product: WorkProduct;
  release: ReleaseDetail;
  open: ServerNavigation['open'];
  onClose: () => void;
  onEdit: (release: ReleaseDetail) => void;
}) {
  const { catalog, invalidate } = useCatalogApi();
  const { currentUser, users, isGuest } = useDirectoryIdentity();
  const nameLabel = useNameLabel();
  const workQuery = useProductWorkQuery(product.id);
  const reviewKeys = useIdempotencyKey();
  const confirmKeys = useIdempotencyKey();
  const [current, setCurrent] = useState(release);
  const [version, setVersion] = useState(release.version);
  const [review, setReview] = useState<ReleaseReview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [pending, setPending] = useState<'review' | 'confirm' | null>(null);

  useEffect(() => {
    setCurrent(release);
    setVersion(release.version);
    setReview(null);
  }, [release.id]); // Held from opening: a later read was not reviewed.

  useEffect(() => {
    setError(null);
    setStatus(null);
  }, [release.id]);

  const canManageProduct = !isGuest && !product.isArchived && canManageProductCandidate(currentUser, product);
  const canManageRelease = canManageProduct || (!isGuest && !product.isArchived && current.ownerId === currentUser.id);
  const workById = useMemo(
    () => new Map((workQuery.data ?? []).map((item) => [item.id, item])),
    [workQuery.data],
  );

  const refreshLatest = async () => {
    try {
      const latest = await catalog.getRelease(current.id);
      setCurrent(latest);
      setVersion(latest.version);
    } catch {
      // Keep the last readable release; the caller still gets a safe conflict message.
    }
    void invalidate();
  };

  const runReview = async () => {
    if (pending) return;
    const body = { expectedVersion: version };
    setError(null);
    setStatus(null);
    setPending('review');
    try {
      const result = await catalog.reviewRelease(current.id, body, reviewKeys.keyFor(body));
      reviewKeys.reset();
      setReview(result);
      if (!result.isReady) setStatus('Review found blockers. Resolve them before confirming.');
    } catch (err) {
      setReview(null);
      if (isApiError(err, 'conflict')) {
        setError('This release changed. The latest version is loaded; review the release again.');
        await refreshLatest();
      } else if (isRefused(err)) {
        setError('This release is unavailable for your current access.');
      } else {
        setError(formatUserFacingError(err, 'The release could not be reviewed. Try again.'));
      }
    } finally {
      setPending(null);
    }
  };

  const runConfirm = async () => {
    if (pending || !review?.reviewToken || !review.isReady) return;
    const body = { expectedVersion: version, reviewToken: review.reviewToken };
    setError(null);
    setStatus(null);
    setPending('confirm');
    try {
      const confirmed = await catalog.confirmRelease(current.id, body, confirmKeys.keyFor(body));
      confirmKeys.reset();
      setCurrent(confirmed);
      setVersion(confirmed.version);
      setReview(null);
      setStatus('Release confirmed.');
      void invalidate();
    } catch (err) {
      if (isApiError(err, 'conflict')) {
        confirmKeys.reset();
        setReview(null);
        setError('This release changed or its review is stale. Review the release again before confirming.');
        await refreshLatest();
      } else if (isRefused(err)) {
        setError('This release is unavailable for your current access.');
      } else {
        setError(formatUserFacingError(err, 'The release could not be confirmed. Try again.'));
      }
    } finally {
      setPending(null);
    }
  };

  const published = current.status === 'released';
  const snapshot = current.snapshot ?? null;
  const lead = findUser(users, current.ownerId);

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent
        title={current.name}
        description={`Release · ${published ? 'Released' : 'Planned'}`}
        className={dialogContentClass}
      >
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {(published || current.correctsReleaseId) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {current.correctsReleaseId && <Badge tone="gray">Corrects an earlier release</Badge>}
              {published && <Badge tone="gray">Contents locked</Badge>}
            </div>
          )}
          <InlineAlert>{error}</InlineAlert>
          {status && <StatusNote>{status}</StatusNote>}

          {published ? (
            <ReleasedBody
              snapshot={snapshot}
              users={users}
              open={open}
            />
          ) : (
            <>
              {product.isArchived ? (
                <ReadOnlyNotice>Archived product. This draft release is read-only.</ReadOnlyNotice>
              ) : !canManageRelease ? (
                <ReadOnlyNotice>
                  View only. Only a product manager or the release lead can edit, review or confirm this release.
                </ReadOnlyNotice>
              ) : null}
              <dl className="rounded-lg border border-border px-3 py-1">
                <KeyValue label="Product">{product.name}</KeyValue>
                <KeyValue label="Release lead">{nameLabel(current.ownerId, lead?.name)}</KeyValue>
                <KeyValue label="Planned date">{formatOn(current.plannedOn)}</KeyValue>
                {current.notes && <KeyValue label="Notes"><span className="whitespace-pre-wrap">{current.notes}</span></KeyValue>}
              </dl>
              <section aria-label="Release scope" className="space-y-2">
                <h3 className="text-sm font-semibold text-foreground">
                  Work included <span className="font-normal tabular-nums text-fg-3">{current.itemIds.length}</span>
                </h3>
                {workQuery.isPending ? (
                  <LoadingState label="Loading release work…" className="py-2" />
                ) : current.itemIds.length === 0 ? (
                  <EmptyState className="py-4">No work items selected in this draft.</EmptyState>
                ) : (
                  <ul className="divide-y divide-border rounded-md border border-border">
                    {current.itemIds.map((itemId) => {
                      const item = workById.get(itemId);
                      return (
                        <li key={itemId} className="flex min-w-0 flex-wrap items-center gap-2 px-2.5 py-2">
                          <button
                            type="button"
                            onClick={() => open({ kind: 'item', id: itemId })}
                            className="min-w-0 flex-1 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                          >
                            <span className="block truncate text-[13px] font-medium text-foreground hover:underline">
                              {item ? (
                                <>
                                  <span className="mr-1.5 text-xs tabular-nums text-fg-3">{item.key}</span>
                                  {item.title}
                                </>
                              ) : (
                                'Linked work item'
                              )}
                            </span>
                            {item?.isBlocked && (
                              <span className="block text-[11px] text-fg-3">
                                Blocked
                              </span>
                            )}
                          </button>
                          {item && <Badge tone={item.category === 'done' ? 'green' : 'gray'}>{statusLabel(item.typeKey, item.category)}</Badge>}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>

              {review && (
                <section aria-label="Release review" className="space-y-2 rounded-md border border-border p-3">
                  <h3 className="text-sm font-semibold text-foreground">
                    {review.isReady ? 'Ready for confirmation' : 'Release blocked'}
                  </h3>
                  {review.isReady ? (
                    <p className="text-xs text-fg-2">
                      All included work is ready. Confirming records the release, and its contents cannot change after that.
                    </p>
                  ) : (
                    <ul className="space-y-1.5">
                      {review.blockers.map((blocker, index) => (
                        <li key={`${blocker.kind}-${blocker.itemId ?? 'scope'}-${index}`} className="text-xs text-fg-2">
                          <span className="mr-1 font-medium text-destructive">{blocker.kind}:</span>
                          {blocker.message}
                          {blocker.itemId && (
                            <button
                              type="button"
                              onClick={() => open({ kind: 'item', id: blocker.itemId! })}
                              className="ml-1 text-link hover:underline"
                            >
                              Open work
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              )}
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
          <Button type="button" variant="ghost" size="sm" disabled={Boolean(pending)} onClick={onClose}>
            Close
          </Button>
          {!published && canManageRelease && (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={Boolean(pending)}
                onClick={() => onEdit(current)}
              >
                Edit release
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={Boolean(pending)}
                onClick={() => void runReview()}
              >
                {pending === 'review' ? 'Reviewing…' : 'Review release'}
              </Button>
              {review?.isReady && review.reviewToken && (
                <Button
                  type="button"
                  size="sm"
                  disabled={Boolean(pending)}
                  onClick={() => void runConfirm()}
                >
                  <Rocket className="h-3.5 w-3.5" aria-hidden="true" />
                  {pending === 'confirm' ? 'Confirming…' : 'Confirm release'}
                </Button>
              )}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ReleasedBody({
  snapshot,
  users,
  open,
}: {
  snapshot: ReleaseDetail['snapshot'] | null;
  users: readonly UserProfile[];
  open: ServerNavigation['open'];
}) {
  const nameLabel = useNameLabel();
  if (!snapshot) {
    return (
      <ReadOnlyNotice>
        Released versions are read-only. The immutable snapshot detail is unavailable for your current access.
      </ReadOnlyNotice>
    );
  }
  return (
    <div className="space-y-4">
      <section aria-label="Release history" className="rounded-md border border-border p-3">
        <h3 className="mb-1 text-sm font-semibold text-foreground">Release history</h3>
        <dl className="divide-y divide-border/80">
          <KeyValue label="Product">{snapshot.productName}</KeyValue>
          <KeyValue label="Release">{snapshot.releaseName}</KeyValue>
          <KeyValue label="Lead">{nameLabel(snapshot.leadId, findUser(users, snapshot.leadId)?.name)}</KeyValue>
          <KeyValue label="Planned date">{formatOn(snapshot.plannedOn)}</KeyValue>
          <KeyValue label="Released at">{formatTimestamp(snapshot.releasedAt)}</KeyValue>
          <KeyValue label="Confirmed by">{nameLabel(snapshot.confirmedBy, findUser(users, snapshot.confirmedBy)?.name)}</KeyValue>
          <KeyValue label="Release version">{snapshot.releaseVersion}</KeyValue>
          {snapshot.notes && <KeyValue label="Notes"><span className="whitespace-pre-wrap">{snapshot.notes}</span></KeyValue>}
        </dl>
      </section>

      <section aria-label="Snapshot items" className="space-y-2">
        <h3 className="text-sm font-semibold text-foreground">
          Frozen scope <span className="font-normal tabular-nums text-fg-3">{snapshot.items.length}</span>
        </h3>
        {snapshot.items.length === 0 ? (
          <p className="text-xs text-fg-3">No items remain visible in this snapshot.</p>
        ) : (
          <ul className="divide-y divide-border rounded-md border border-border">
            {snapshot.items.map((item) => (
              <li key={item.itemId} className="min-w-0 px-2.5 py-2">
                <button
                  type="button"
                  onClick={() => open({ kind: 'item', id: item.itemId })}
                  className="w-full min-w-0 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <span className="block truncate text-[13px] font-medium text-foreground hover:underline">
                    <span className="mr-1.5 text-xs tabular-nums text-fg-3">{item.itemKey}</span>
                    {item.itemTitle}
                  </span>
                  <span className="block text-[11px] text-fg-3">
                    Version {item.itemVersion}
                    {item.projectName ? ` · ${item.projectName}` : ''}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {snapshot.features.length > 0 && (
        <section aria-label="Snapshot features" className="space-y-1.5">
          <h3 className="text-sm font-semibold text-foreground">Features at release</h3>
          <ul className="space-y-1">
            {snapshot.features.map((feature) => (
              <li key={feature.featureId} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-2.5 py-2 text-[13px]">
                <span className="min-w-0 truncate text-foreground">{feature.featureName}</span>
                <Badge tone="gray">{STAGE_LABEL[feature.featureStage] ?? feature.featureStage}</Badge>
              </li>
            ))}
          </ul>
        </section>
      )}

      {snapshot.decisions.length > 0 && (
        <section aria-label="Snapshot decisions" className="space-y-1.5">
          <h3 className="text-sm font-semibold text-foreground">Decisions at release</h3>
          <ul className="space-y-1.5">
            {snapshot.decisions.map((decision) => (
              <li key={decision.decisionId} className="rounded-md border border-border px-2.5 py-2">
                <p className="text-[13px] font-medium text-foreground">{decision.title}</p>
                <p className="mt-0.5 whitespace-pre-wrap text-xs text-fg-2">{decision.reason}</p>
                <p className="mt-0.5 text-[11px] text-fg-3">{nameLabel(decision.actorId, findUser(users, decision.actorId)?.name)}</p>
              </li>
            ))}
          </ul>
        </section>
      )}

      {snapshot.opportunities.length > 0 && (
        <section aria-label="Snapshot feedback" className="space-y-1.5">
          <h3 className="text-sm font-semibold text-foreground">Feedback at release</h3>
          <ul className="space-y-1.5">
            {snapshot.opportunities.map((opportunity) => (
              <li key={opportunity.opportunityId} className="flex flex-wrap items-start justify-between gap-2 rounded-md border border-border px-2.5 py-2">
                <span className="min-w-0 flex-1 break-words text-[13px] text-foreground">{opportunity.problem}</span>
                <Badge tone={opportunity.wasResolved ? 'green' : 'gray'}>
                  {opportunity.wasResolved ? 'Resolved' : 'Open'}
                </Badge>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
