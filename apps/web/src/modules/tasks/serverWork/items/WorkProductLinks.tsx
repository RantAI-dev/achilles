import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { ArrowUpRight } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { Checkbox } from '../../../../components/ui/checkbox';
import { LoadMoreFooter } from '../../../../components/ui/LoadMoreFooter';
import { formatMutationError } from '../../../../api/errors';
import type { ReplaceWorkLinks, WorkItemDetail } from '../../../../api/clients/work/items';
import type { WorkProduct } from '../../../../api/clients/work/contexts';
import { useAchilles } from '../../../../store/AchillesContext';
import { Section } from '../../taskDetailParts';
import { useWorkApi, useWorkScope, isWorkConflict, isGuestUser } from './api';
import { rebaseIds } from './draftRebase';
import { reasonLabel } from './labels';
import { WorkRelationsFeatureLinks } from './WorkRelationsFeatureLinks';
import {
  buildLinkReplacement,
  conflictRefreshMessage,
  invalidateWorkScope,
} from './workRelationLinks';

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((id) => setA.has(id));
}

export interface WorkProductLinksProps {
  detail: WorkItemDetail;
  products: readonly WorkProduct[];
  hasMoreProducts: boolean;
  loadingMoreProducts: boolean;
  productsLoadMoreError?: unknown;
  onLoadMoreProducts: () => void;
}

export const WorkProductLinks: React.FC<WorkProductLinksProps> = ({
  detail,
  products,
  hasMoreProducts,
  loadingMoreProducts,
  productsLoadMoreError,
  onLoadMoreProducts,
}) => {
  const api = useWorkApi();
  const app = useAchilles();
  const scope = useWorkScope();
  const actorKey = `${scope.epoch}:${scope.orgId}:${scope.userId}`;
  const isGuest = isGuestUser(app.currentUser.orgRole);
  const [selected, setSelected] = useState<string[]>(() => [...detail.productIds]);
  const baselineRef = useRef<string[]>([...detail.productIds]);
  const selectedRef = useRef<string[]>(selected);
  selectedRef.current = selected;
  const itemRef = useRef(detail.id);
  const actorRef = useRef(actorKey);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [conflict, setConflict] = useState(false);

  useEffect(() => {
    const previous = baselineRef.current;
    const switched = detail.id !== itemRef.current || actorKey !== actorRef.current;
    setSelected(switched ? [...detail.productIds] : rebaseIds(selectedRef.current, previous, detail.productIds));
    if (switched) {
      setError('');
      setNotice('');
      setConflict(false);
    }
    itemRef.current = detail.id;
    actorRef.current = actorKey;
    baselineRef.current = [...detail.productIds];
  }, [detail.id, detail.version, actorKey]);

  const mutation = useMutation({
    mutationFn: (input: { itemId: string; body: ReplaceWorkLinks }) =>
      api.items.replaceWorkItemLinks(input.itemId, input.body),
  });

  const canManage = detail.capabilities.canManageLinks && !detail.isArchived && !isGuest;
  const dirty = !sameIds(selected, detail.productIds);
  const activeProducts = useMemo(
    () => products.filter((product) => !product.isArchived || selected.includes(product.id)),
    [products, selected],
  );
  const missing = selected.filter((id) => !products.some((product) => product.id === id));
  const contributions = detail.productContributions;

  const toggle = (productId: string, checked: boolean) => {
    setSelected((previous) =>
      checked ? [...new Set([...previous, productId])] : previous.filter((id) => id !== productId),
    );
    setError('');
    setNotice('');
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (mutation.isPending) return;
    if (!canManage) {
      setError('You cannot change product links for this work.');
      return;
    }
    setError('');
    setNotice('');
    try {
      const updated = await mutation.mutateAsync({
        itemId: detail.id,
        body: buildLinkReplacement(detail, { productIds: selected }),
      });
      api.putDetail(updated);
      await invalidateWorkScope(api.queryClient, api.scope);
      setConflict(false);
      setSelected([...updated.productIds]);
      baselineRef.current = [...updated.productIds];
      setNotice('Product links updated.');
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
    setNotice('Latest values loaded. Review your product links and try again.');
  };

  return (
    <>
      <Section title="Product links">
      {contributions.length > 0 ? (
        <ul className="space-y-1">
          {contributions.map((contribution) => {
            const names = products
              .filter((product) => product.id === contribution.productId)
              .map((product) => product.name);
            const label = names[0] ?? 'Linked product';
            return (
              <li key={contribution.productId} className="flex flex-wrap items-center gap-1.5 text-[13px]">
                <span className="inline-flex min-w-0 items-center gap-1 text-fg-2">
                  <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
                  <span className="truncate underline decoration-border underline-offset-[3px]">{label}</span>
                </span>
                {contribution.reasons.map((reason) => (
                  <span
                    key={reason}
                    className="rounded-full border border-border bg-muted/40 px-1.5 py-0.5 text-[10px] text-fg-3"
                  >
                    {reasonLabel(reason)}
                  </span>
                ))}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-[13px] text-fg-3">No product linked</p>
      )}
      <form onSubmit={submit} noValidate className="mt-2 space-y-2">
        <fieldset className="space-y-1">
          <legend className="text-xs font-medium text-muted-foreground">Products</legend>
          {activeProducts.length === 0 && missing.length === 0 ? (
            <p className="text-xs text-fg-3">No products available in this view.</p>
          ) : (
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {activeProducts.map((product) => (
                <label
                  key={product.id}
                  className="flex min-h-9 items-center gap-2 text-[13px] text-foreground max-md:min-h-11"
                >
                  <Checkbox
                    checked={selected.includes(product.id)}
                    disabled={!canManage || (product.isArchived && !detail.productIds.includes(product.id))}
                    onCheckedChange={(checked) => toggle(product.id, checked)}
                    aria-label={product.name}
                  />
                  <span>
                    {product.name}
                    {product.isArchived ? ' (archived)' : ''}
                  </span>
                </label>
              ))}
              {missing.map((id) => (
                <label
                  key={id}
                  className="flex min-h-9 items-center gap-2 text-[13px] text-foreground max-md:min-h-11"
                >
                  <Checkbox
                    checked={selected.includes(id)}
                    disabled={!canManage}
                    onCheckedChange={(checked) => toggle(id, checked)}
                    aria-label="Selected product"
                  />
                  <span>Selected product</span>
                </label>
              ))}
            </div>
          )}
          <LoadMoreFooter
            hasNextPage={hasMoreProducts}
            loadingMore={loadingMoreProducts}
            error={productsLoadMoreError}
            errorMessage={productsLoadMoreError ? formatMutationError(productsLoadMoreError) : undefined}
            loadMoreLabel="Load more products"
            loadingLabel="Loading products…"
            onLoadMore={onLoadMoreProducts}
            className="pt-0"
          />
        </fieldset>
        {conflict && (
          <div>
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
            className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
          >
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="text-xs text-fg-2">
            {notice}
          </p>
        )}
        <div className="flex justify-end">
          <Button
            type="submit"
            variant="outline"
            size="sm"
            disabled={!canManage || !dirty || mutation.isPending}
            className="max-md:h-11"
          >
            {mutation.isPending ? 'Saving…' : 'Save product links'}
          </Button>
        </div>
      </form>
      </Section>
      <WorkRelationsFeatureLinks
        detail={detail}
        products={products}
        hasMoreProducts={hasMoreProducts}
        loadingMoreProducts={loadingMoreProducts}
        productsLoadMoreError={productsLoadMoreError}
        onLoadMoreProducts={onLoadMoreProducts}
      />
    </>
  );
};
