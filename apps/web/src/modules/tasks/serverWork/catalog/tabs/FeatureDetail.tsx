import { useMemo, useState } from 'react';
import { ArrowLeft, FileText, Link2, Plus, Scale } from 'lucide-react';
import { Button } from '../../../../../components/ui/button';
import { formatUserFacingError, isApiError, isRefused } from '../../../../../api/errors';
import type { WorkProduct } from '../../../../../api/clients/work/contexts';
import type { FeatureSummary, ProductArea } from '../client';
import { useCatalogApi, useFeatureDetailQuery, useFeatureWorkQuery } from '../data';
import type { ServerNavigation } from '../../contract';
import { canManageProductCandidate, findUser, useDirectoryIdentity } from '../../contexts/identity';
import { CreateFeatureDialog } from './CreateFeatureDialog';
import { FeatureEditDialog } from './FeatureEditDialog';
import { FeatureLinkWorkDialog } from './FeatureLinkWorkDialog';
import { AddDecisionDialog, AddDocumentDialog } from './FeatureReferenceDialogs';
import {
  Badge,
  ErrorState,
  InlineAlert,
  KeyValue,
  LoadingState,
  ReadOnlyNotice,
  STAGE_LABEL,
  STAGE_TONE,
  StatusNote,
  checkboxClass,
  formatOn,
  formatTimestamp,
} from '../ui';
import { useNameLabel } from '../../unknownName';

export function FeatureDetail({
  product,
  featureId,
  areas,
  features,
  onBack,
  onOpenFeature,
  open,
}: {
  product: WorkProduct;
  featureId: string;
  areas: readonly ProductArea[];
  features: readonly FeatureSummary[];
  includedRetired?: boolean;
  onBack: () => void;
  onOpenFeature: (featureId: string) => void;
  open: ServerNavigation['open'];
}) {
  const { items, invalidate } = useCatalogApi();
  const { currentUser, users, isGuest } = useDirectoryIdentity();
  const nameLabel = useNameLabel();
  const detailQuery = useFeatureDetailQuery(featureId);
  const detail = detailQuery.data;
  const [includeChildren, setIncludeChildren] = useState(true);
  const [editOpen, setEditOpen] = useState(false);
  const [subOpen, setSubOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [decisionOpen, setDecisionOpen] = useState(false);
  const [documentOpen, setDocumentOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [unlinkingId, setUnlinkingId] = useState<string | null>(null);

  const workIds = useMemo(
    () => (!detail ? [] : includeChildren ? [detail.id, ...detail.subfeatureIds] : [detail.id]),
    [detail, includeChildren],
  );
  const work = useFeatureWorkQuery(workIds);
  const canManageProduct =
    !isGuest && !product.isArchived && canManageProductCandidate(currentUser, product);

  if (detailQuery.isPending) {
    return (
      <div className="p-4">
        <Button type="button" variant="ghost" size="sm" onClick={onBack}>
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          Back to catalog
        </Button>
        <LoadingState label="Loading feature…" />
      </div>
    );
  }
  if (detailQuery.isError || !detail) {
    return (
      <div className="space-y-3 p-4">
        <Button type="button" variant="ghost" size="sm" onClick={onBack}>
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          Back to catalog
        </Button>
        <ErrorState
          error={detailQuery.error}
          fallback="The feature could not be loaded."
          onRetry={() => void detailQuery.refetch()}
        />
      </div>
    );
  }

  const feature = detail;
  const canEditFeature =
    !isGuest && !product.isArchived && (canManageProduct || feature.ownerId === currentUser.id);
  const area = areas.find((entry) => entry.id === feature.areaId);
  const parent = feature.parentId ? features.find((entry) => entry.id === feature.parentId) : undefined;
  const childFeatures = feature.subfeatureIds
    .map((id) => features.find((entry) => entry.id === id))
    .filter((entry): entry is FeatureSummary => Boolean(entry));
  const nameFor = (id: string) => features.find((entry) => entry.id === id)?.name ?? 'Linked feature';

  const unlinkWork = async (itemId: string, key: string) => {
    if (unlinkingId) return;
    setError(null);
    setStatus(null);
    setUnlinkingId(itemId);
    try {
      const item = await items.getWorkItem(itemId);
      await items.replaceWorkItemLinks(itemId, {
        expectedVersion: item.version,
        productIds: item.productIds,
        featureIds: item.featureIds.filter((id) => id !== feature.id),
        blockedByIds: item.blockedByIds,
        relatedIds: item.relatedIds,
        duplicateOfId: item.duplicateOfId ?? null,
      });
      void invalidate();
      setStatus(`Unlinked ${key} from ${feature.name}.`);
    } catch (err) {
      if (isApiError(err, 'conflict')) {
        setError('This work item changed. Refresh and try again.');
        void invalidate();
      } else if (isRefused(err)) {
        setError('This work item is unavailable for your current access.');
      } else {
        setError(formatUserFacingError(err, 'The work item could not be unlinked. Try again.'));
      }
    } finally {
      setUnlinkingId(null);
    }
  };

  return (
    <div className="min-w-0 space-y-4 p-4 md:px-6">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onBack}>
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          Back to catalog
        </Button>
        <span className="text-xs text-fg-3">/ {area?.name ?? 'Area'}</span>
        {parent && (
          <>
            <span className="text-xs text-fg-3">/</span>
            <button
              type="button"
              onClick={() => onOpenFeature(parent.id)}
              className="text-xs text-fg-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              {parent.name}
            </button>
          </>
        )}
      </div>

      <header className="flex min-w-0 flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="break-words text-base font-semibold tracking-[-0.01em] text-foreground">{feature.name}</h2>
            <Badge tone={STAGE_TONE[feature.stage] ?? 'gray'}>{STAGE_LABEL[feature.stage] ?? feature.stage}</Badge>
          </div>
          <p className="mt-1 max-w-3xl whitespace-pre-wrap text-[13px] text-fg-2">
            {feature.description || 'No description yet.'}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {canEditFeature && (
            <Button type="button" size="sm" variant="outline" onClick={() => setEditOpen(true)}>
              Edit feature
            </Button>
          )}
          {canManageProduct && !feature.parentId && feature.stage !== 'retired' && (
            <Button type="button" size="sm" variant="outline" onClick={() => setSubOpen(true)}>
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              New subfeature
            </Button>
          )}
        </div>
      </header>

      {product.isArchived ? (
        <ReadOnlyNotice>Archived. This product and its catalog history are read-only.</ReadOnlyNotice>
      ) : !canEditFeature && !canManageProduct ? (
        <ReadOnlyNotice>
          View only. Ask the product manager or feature owner to edit this feature.
        </ReadOnlyNotice>
      ) : null}
      <InlineAlert>{error}</InlineAlert>
      {status && <StatusNote>{status}</StatusNote>}

      <div className="grid min-w-0 gap-x-8 gap-y-5 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-4">
          <section aria-label="Feature work" className="min-w-0 border-b border-border pb-5 last:border-b-0 last:pb-0">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-foreground">
                Linked work{' '}
                <span className="font-normal tabular-nums text-fg-3">
                  {work.isSuccess ? work.data.length : ''}
                </span>
              </h3>
              <div className="flex flex-wrap items-center gap-2">
                {feature.subfeatureIds.length > 0 && (
                  <label className="flex items-center gap-1.5 text-xs text-fg-2">
                    <input
                      type="checkbox"
                      checked={includeChildren}
                      onChange={(event) => setIncludeChildren(event.target.checked)}
                      className={checkboxClass}
                    />
                    Include subfeatures
                  </label>
                )}
                {canEditFeature && (
                  <Button type="button" size="sm" variant="outline" onClick={() => setLinkOpen(true)}>
                    <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                    Link work
                  </Button>
                )}
              </div>
            </div>
            {work.isPending && workIds.length > 0 && <LoadingState label="Loading linked work…" />}
            {work.isError && (
              <ErrorState error={work.error} fallback="Linked work could not be loaded." onRetry={() => void work.refetch()} />
            )}
            {work.isSuccess && work.data.length === 0 && (
              <p className="text-sm text-fg-2">
                {workIds.length > 1
                  ? 'No work is linked to this feature or its subfeatures yet.'
                  : 'No work is linked to this feature yet.'}
              </p>
            )}
            {work.isSuccess && work.data.length > 0 && (
              <ul className="divide-y divide-border">
                {work.data.map((item) => (
                  <li key={item.id} className="flex min-w-0 flex-wrap items-center gap-2 py-2.5">
                    <button
                      type="button"
                      onClick={() => open({ kind: 'item', id: item.id })}
                      className="min-w-0 flex-1 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      <span className="block truncate text-[13px] font-medium text-foreground hover:underline">
                        <span className="mr-1.5 text-xs tabular-nums text-fg-3">{item.key}</span>
                        {item.title}
                      </span>
                      <span className="block text-[11px] text-fg-3">
                        {item.typeKey} · {item.category}
                        {item.dueOn ? ` · Due ${formatOn(item.dueOn)}` : ''}
                        {item.isBlocked ? ' · Blocked' : ''}
                      </span>
                    </button>
                    {canEditFeature && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={Boolean(unlinkingId)}
                        aria-label={`Unlink ${item.key}`}
                        onClick={() => void unlinkWork(item.id, item.key)}
                      >
                        {unlinkingId === item.id ? 'Unlinking…' : 'Unlink'}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section aria-label="Feature decisions" className="min-w-0 border-b border-border pb-5 last:border-b-0 last:pb-0">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h3 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
                <Scale className="h-3.5 w-3.5 text-fg-3" aria-hidden="true" />
                Decision records
              </h3>
              {canEditFeature && (
                <Button type="button" size="sm" variant="outline" onClick={() => setDecisionOpen(true)}>
                  Add decision
                </Button>
              )}
            </div>
            {feature.decisions.length === 0 ? (
              <p className="text-[13px] text-fg-3">No decisions recorded yet.</p>
            ) : (
              <ul className="space-y-2">
                {feature.decisions.map((decision) => (
                  <li key={decision.id} className="border-t border-border pt-2 first:border-t-0 first:pt-0">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="min-w-0 text-[13px] font-medium text-foreground">{decision.title}</p>
                      <Badge tone={decision.isSuperseded ? 'gray' : 'green'}>
                        {decision.isSuperseded ? 'Superseded' : 'Current'}
                      </Badge>
                    </div>
                    <p className="mt-1 whitespace-pre-wrap text-xs text-fg-2">{decision.reason}</p>
                    <p className="mt-1 text-[11px] text-fg-3">
                      {nameLabel(decision.actorId, findUser(users, decision.actorId)?.name)} · {formatTimestamp(decision.createdAt)}
                      {decision.supersedesId ? ` · Supersedes ${feature.decisions.find((entry) => entry.id === decision.supersedesId)?.title ?? 'earlier decision'}` : ''}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section aria-label="Feature specifications" className="min-w-0 border-b border-border pb-5 last:border-b-0 last:pb-0">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h3 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
                <FileText className="h-3.5 w-3.5 text-fg-3" aria-hidden="true" />
                Specifications
              </h3>
              {canEditFeature && (
                <Button type="button" size="sm" variant="outline" onClick={() => setDocumentOpen(true)}>
                  Add specification
                </Button>
              )}
            </div>
            {feature.documents.length === 0 ? (
              <p className="text-[13px] text-fg-3">No specifications linked yet.</p>
            ) : (
              <ul className="divide-y divide-border">
                {feature.documents.map((doc) => (
                  <li key={doc.id} className="flex min-w-0 flex-wrap items-center gap-2 py-2">
                    <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">{doc.title || doc.sourceId}</span>
                    <span className="text-[11px] text-fg-3">
                      {doc.sourceId}{doc.revision ? ` · ${doc.revision}` : ''}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>

        <div className="min-w-0 space-y-4 lg:border-l lg:border-border lg:pl-8">
          <section aria-label="Feature details" className="min-w-0 border-b border-border pb-5 last:border-b-0 last:pb-0">
            <h3 className="mb-2 text-sm font-semibold text-foreground">Feature details</h3>
            <dl className="divide-y divide-border/80">
              <KeyValue label="Owner">{nameLabel(feature.ownerId, findUser(users, feature.ownerId)?.name)}</KeyValue>
              <KeyValue label="Area">{area?.name ?? 'Area'}</KeyValue>
              <KeyValue label="Parent">{parent?.name ?? 'Top level'}</KeyValue>
              <KeyValue label="Stage">{STAGE_LABEL[feature.stage] ?? feature.stage}</KeyValue>
              {feature.effectiveOn ? <KeyValue label="Effective">{formatOn(feature.effectiveOn)}</KeyValue> : null}
              {feature.stageReason ? <KeyValue label="Stage reason">{feature.stageReason}</KeyValue> : null}
              {feature.migrationMessage ? <KeyValue label="Migration">{feature.migrationMessage}</KeyValue> : null}
            </dl>
          </section>

          <section aria-label="Subfeatures" className="min-w-0 border-b border-border pb-5 last:border-b-0 last:pb-0">
            <h3 className="mb-2 text-sm font-semibold text-foreground">Subfeatures</h3>
            {childFeatures.length === 0 ? (
              <p className="text-[13px] text-fg-3">No subfeatures.</p>
            ) : (
              <ul className="space-y-1">
                {childFeatures.map((child) => (
                  <li key={child.id}>
                    <button
                      type="button"
                      onClick={() => onOpenFeature(child.id)}
                      className="flex w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      <span className="truncate text-foreground">{child.name}</span>
                      <Badge tone={STAGE_TONE[child.stage] ?? 'gray'}>{STAGE_LABEL[child.stage] ?? child.stage}</Badge>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section aria-label="Feature dependencies" className="min-w-0 border-b border-border pb-5 last:border-b-0 last:pb-0">
            <h3 className="mb-2 text-sm font-semibold text-foreground">Depends on</h3>
            {feature.dependencyIds.length === 0 ? (
              <p className="text-[13px] text-fg-3">No feature dependencies.</p>
            ) : (
              <ul className="space-y-1">
                {feature.dependencyIds.map((id) => (
                  <li key={id} className="truncate text-[13px] text-foreground">
                    {features.some((entry) => entry.id === id) ? (
                      <button type="button" onClick={() => onOpenFeature(id)} className="text-left hover:underline">
                        {nameFor(id)}
                      </button>
                    ) : (
                      nameFor(id)
                    )}
                  </li>
                ))}
              </ul>
            )}
            {feature.usedByIds.length > 0 && (
              <>
                <h4 className="mt-3 text-xs font-semibold text-fg-2">Required by</h4>
                <ul className="mt-1 space-y-1">
                  {feature.usedByIds.map((id) => (
                    <li key={id} className="truncate text-[13px] text-foreground">
                      {features.some((entry) => entry.id === id) ? (
                        <button type="button" onClick={() => onOpenFeature(id)} className="text-left hover:underline">
                          {nameFor(id)}
                        </button>
                      ) : (
                        nameFor(id)
                      )}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </section>
        </div>
      </div>

      {editOpen && (
        <FeatureEditDialog
          feature={feature}
          areas={areas}
          features={features}
          onClose={() => setEditOpen(false)}
          onSaved={() => {
            setEditOpen(false);
            setStatus('Feature saved.');
          }}
        />
      )}
      {subOpen && (
        <CreateFeatureDialog
          product={product}
          areas={areas}
          features={features}
          initialAreaId={feature.areaId}
          parent={{ id: feature.id, areaId: feature.areaId, name: feature.name }}
          onClose={() => setSubOpen(false)}
          onCreated={(created) => {
            setSubOpen(false);
            onOpenFeature(created.id);
          }}
        />
      )}
      {linkOpen && (
        <FeatureLinkWorkDialog
          productId={product.id}
          featureId={feature.id}
          excludedIds={[...new Set([...feature.linkedWorkItemIds, ...(work.data ?? []).map((item) => item.id)])]}
          onClose={() => setLinkOpen(false)}
          onLinked={() => setStatus('Work linked.')}
        />
      )}
      {decisionOpen && (
        <AddDecisionDialog
          featureId={feature.id}
          decisions={feature.decisions}
          onClose={() => {
            setDecisionOpen(false);
            setStatus('Decision recorded.');
          }}
        />
      )}
      {documentOpen && (
        <AddDocumentDialog
          featureId={feature.id}
          onClose={() => {
            setDocumentOpen(false);
            setStatus('Specification linked.');
          }}
        />
      )}
    </div>
  );
}
