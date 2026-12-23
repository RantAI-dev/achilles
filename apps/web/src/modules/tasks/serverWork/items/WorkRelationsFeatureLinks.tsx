import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Button } from '../../../../components/ui/button';
import { formatMutationError, isRefused } from '../../../../api/errors';
import type { ReplaceWorkLinks, WorkItemDetail } from '../../../../api/clients/work/items';
import type { WorkProduct } from '../../../../api/clients/work/contexts';
import type { FeatureSummary } from '../../../../api/clients/work/catalog';
import { useAchilles } from '../../../../store/AchillesContext';
import { inputClass } from '../../registryWork/formStyles';
import { Section } from '../../taskDetailParts';
import { useWorkApi, useWorkScope, isWorkConflict } from './api';
import { flattenPages } from './queries';
import {
  buildLinkReplacement,
  canManageWorkLinks,
  conflictRefreshMessage,
  invalidateWorkScope,
  withoutId,
  withUniqueId,
  workLinksReadOnlyReason,
} from './workRelationLinks';
import { useRelationFeatureDetail, useRelationFeatureSearch } from './workRelationQueries';

export interface WorkRelationsFeatureLinksProps {
  detail: WorkItemDetail;
  products: readonly WorkProduct[];
  hasMoreProducts: boolean;
  loadingMoreProducts: boolean;
  onLoadMoreProducts: () => void;
}

const FeatureLinkRow: React.FC<{
  featureId: string;
  label: string;
  canManage: boolean;
  pending: boolean;
  onRemove: (featureId: string) => void;
}> = ({ featureId, label, canManage, pending, onRemove }) => (
  <li className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
    <span className="min-w-0 break-words text-fg-2">
      {label}
      {label.startsWith('Linked feature') ? ` · ${featureId.slice(0, 8)}` : ''}
    </span>
    {canManage && (
      <button
        type="button"
        aria-label={`Remove feature ${label}`}
        disabled={pending}
        onClick={() => onRemove(featureId)}
        className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50 max-md:min-h-11 cursor-pointer"
      >
        Remove
      </button>
    )}
  </li>
);

const LinkedFeatureRow: React.FC<{
  featureId: string;
  canManage: boolean;
  pending: boolean;
  onRemove: (featureId: string) => void;
}> = ({ featureId, canManage, pending, onRemove }) => {
  const detail = useRelationFeatureDetail(featureId);
  const label = detail.data?.name ?? (detail.isError ? 'Linked feature' : 'Loading feature…');
  return (
    <FeatureLinkRow
      featureId={featureId}
      label={label}
      canManage={canManage}
      pending={pending}
      onRemove={onRemove}
    />
  );
};

export const WorkRelationsFeatureLinks: React.FC<WorkRelationsFeatureLinksProps> = ({
  detail,
  products,
  hasMoreProducts,
  loadingMoreProducts,
  onLoadMoreProducts,
}) => {
  const api = useWorkApi();
  const app = useAchilles();
  const scope = useWorkScope();
  const actorKey = `${scope.epoch}:${scope.orgId}:${scope.userId}`;
  const canManage = canManageWorkLinks(detail, app.currentUser.orgRole);
  const readOnlyReason = workLinksReadOnlyReason(detail, app.currentUser.orgRole);
  const itemRef = useRef(detail.id);
  const actorRef = useRef(actorKey);
  const initialProduct = () => detail.productIds[0] ?? '';
  const [productId, setProductId] = useState(initialProduct);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [conflict, setConflict] = useState(false);

  useEffect(() => {
    if (detail.id === itemRef.current && actorKey === actorRef.current) return;
    itemRef.current = detail.id;
    actorRef.current = actorKey;
    setProductId(initialProduct());
    setQuery('');
    setError('');
    setNotice('');
    setConflict(false);
    // Reset only when the item or acting scope changes; version refreshes keep the draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail.id, actorKey]);

  const search = useRelationFeatureSearch(productId, query, canManage && Boolean(productId));
  const results = useMemo(
    () => flattenPages<FeatureSummary>(search.data?.pages ?? []),
    [search.data],
  );
  const candidates = useMemo(
    () => results.filter((feature) => !detail.featureIds.includes(feature.id)),
    [results, detail.featureIds],
  );

  const productOptions = useMemo(() => {
    const ids = new Set(products.map((product) => product.id));
    const missing = detail.productIds.filter((id) => !ids.has(id));
    return { missing };
  }, [products, detail.productIds]);

  const mutation = useMutation({
    mutationFn: (input: { itemId: string; body: ReplaceWorkLinks }) =>
      api.items.replaceWorkItemLinks(input.itemId, input.body),
  });

  const replaceFeatures = async (nextIds: string[], successNotice: string) => {
    if (mutation.isPending) return;
    if (!canManage) {
      setError(readOnlyReason ?? 'You cannot change feature links for this work.');
      return;
    }
    setError('');
    setNotice('');
    try {
      const updated = await mutation.mutateAsync({
        itemId: detail.id,
        body: buildLinkReplacement(detail, { featureIds: nextIds }),
      });
      api.putDetail(updated);
      await invalidateWorkScope(api.queryClient, api.scope);
      setConflict(false);
      setNotice(successNotice);
    } catch (caught) {
      if (isWorkConflict(caught)) {
        setConflict(true);
        setError(conflictRefreshMessage(caught));
      } else {
        setConflict(false);
        setError(formatMutationError(caught));
      }
    }
  };

  const refreshLatest = async () => {
    if (mutation.isPending) return;
    await invalidateWorkScope(api.queryClient, api.scope);
    setConflict(false);
    setError('');
    setNotice('Latest values loaded. Review your feature links and try again.');
  };

  const searchDenied = search.isError && isRefused(search.error);
  const searchError = search.isError && !searchDenied ? search.error : null;
  const hasProduct = productId !== '';

  return (
    <Section title="Feature links">
      {detail.featureIds.length === 0 ? (
        <p className="text-[13px] text-fg-3">No feature linked</p>
      ) : (
        <ul aria-label="Linked features" className="space-y-1">
          {detail.featureIds.map((featureId) => (
            <LinkedFeatureRow
              key={featureId}
              featureId={featureId}
              canManage={canManage}
              pending={mutation.isPending}
              onRemove={(id) => void replaceFeatures(withoutId(detail.featureIds, id), 'Feature link removed.')}
            />
          ))}
        </ul>
      )}

      {!canManage ? (
        <p className="mt-2 text-xs text-fg-3">
          {readOnlyReason ?? 'You cannot change feature links for this work.'}
        </p>
      ) : (
        <div className="mt-2 space-y-2">
          <div>
            <label className="block text-xs font-medium text-muted-foreground">
              <span>Product for feature links</span>
              <select
                aria-label="Feature product"
                value={productId}
                disabled={mutation.isPending}
                onChange={(event) => {
                  setProductId(event.target.value);
                  setQuery('');
                  setError('');
                  setNotice('');
                  setConflict(false);
                }}
                className={`${inputClass} mt-1 h-8 max-md:h-11`}
              >
                <option value="">Choose a product</option>
                {products.map((product) => (
                  <option
                    key={product.id}
                    value={product.id}
                    disabled={product.isArchived && !detail.productIds.includes(product.id)}
                  >
                    {product.name}
                    {product.isArchived ? ' (archived)' : ''}
                  </option>
                ))}
                {productOptions.missing.map((id) => (
                  <option key={id} value={id}>
                    Linked product
                  </option>
                ))}
              </select>
            </label>
            {hasMoreProducts && (
              <button
                type="button"
                onClick={onLoadMoreProducts}
                disabled={loadingMoreProducts}
                className="mt-1 text-left text-[11px] font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50 max-md:min-h-11 cursor-pointer"
              >
                {loadingMoreProducts ? 'Loading products…' : 'Load more feature products'}
              </button>
            )}
          </div>

          <label className="block text-xs font-medium text-muted-foreground">
            <span>Search features</span>
            <input
              type="search"
              aria-label="Search features"
              value={query}
              disabled={!hasProduct || mutation.isPending}
              onChange={(event) => {
                setQuery(event.target.value);
                setError('');
                setNotice('');
                setConflict(false);
              }}
              placeholder="Search features in this product"
              className={`${inputClass} mt-1 h-8 max-md:h-11`}
            />
          </label>

          {!hasProduct ? (
            <p className="text-xs text-fg-3">
              {products.length === 0 && productOptions.missing.length === 0
                ? 'No products available to search features.'
                : 'Choose a product to search its features.'}
            </p>
          ) : searchDenied ? (
            <p
              role="alert"
              className="cal-tone-orange rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
            >
              Feature search is unavailable.
            </p>
          ) : searchError ? (
            <div className="space-y-1.5">
              <p
                role="alert"
                className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
              >
                Could not search features. {formatMutationError(searchError)}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void search.refetch()}
                className="max-md:h-11"
              >
                Retry feature search
              </Button>
            </div>
          ) : search.isPending ? (
            <p role="status" className="text-xs text-fg-3">
              Searching features…
            </p>
          ) : candidates.length === 0 ? (
            <p className="text-xs text-fg-3">No matching features to add.</p>
          ) : (
            <ul aria-label="Feature candidates" className="space-y-1">
              {candidates.map((feature) => (
                <li
                  key={feature.id}
                  className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 px-2 py-1.5 text-xs"
                >
                  <span className="min-w-0 break-words text-fg-2">
                    {feature.name}
                    {feature.stage ? <span className="text-fg-3"> · {feature.stage}</span> : null}
                  </span>
                  <button
                    type="button"
                    aria-label={`Add feature ${feature.name}`}
                    disabled={mutation.isPending}
                    onClick={() =>
                      void replaceFeatures(
                        withUniqueId(detail.featureIds, feature.id),
                        'Feature link added.',
                      )
                    }
                    className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50 max-md:min-h-11 cursor-pointer"
                  >
                    Add
                  </button>
                </li>
              ))}
            </ul>
          )}

          {hasProduct && search.hasNextPage && (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={search.isFetchingNextPage || mutation.isPending}
                onClick={() => void search.fetchNextPage()}
                className="max-md:h-11"
              >
                {search.isFetchingNextPage ? 'Loading more features…' : 'Load more feature results'}
              </Button>
              {search.isFetchNextPageError && !isRefused(search.error) && (
                <button
                  type="button"
                  onClick={() => void search.fetchNextPage()}
                  className="text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11 cursor-pointer"
                >
                  Retry loading more features
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {conflict && (
        <div className="mt-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void refreshLatest()}
            className="max-md:h-11"
          >
            Refresh latest
          </Button>
        </div>
      )}
      {error && (
        <p
          role="alert"
          className="cal-tone-red mt-2 rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
        >
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="mt-1.5 text-xs text-fg-2">
          {notice}
        </p>
      )}
    </Section>
  );
};
