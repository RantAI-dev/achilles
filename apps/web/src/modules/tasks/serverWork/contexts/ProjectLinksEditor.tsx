import React, { useEffect, useMemo, useState } from 'react';
import { useVersionAtOpen } from '../heldVersion';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import { formatUserFacingError, isApiError } from '../../../../api/errors';
import type {
  ProjectProductLink,
  ProjectProductLinkView,
  WorkProject,
} from '../../../../api/clients/work/contexts';
import { useProjectItemsQuery, useProjectLinksQuery, useProductsQuery, useWorkApi } from './data';
import {
  Badge,
  EmptyState,
  ErrorState,
  Field,
  InlineAlert,
  LoadingState,
  StatusNote,
  checkboxClass,
  dialogContentClass,
  selectClass,
} from './shared';

interface LinkDraft {
  productId: string;
  mode: string;
  itemIds: string[];
}

function payloadFromLinks(links: readonly ProjectProductLinkView[]): ProjectProductLink[] {
  return links.map((link) => ({
    productId: link.productId,
    mode: link.mode,
    itemIds: link.mode === 'all' ? [] : [...link.itemIds],
  }));
}

export const ProjectLinksEditor: React.FC<{
  project: WorkProject;
  canManage: boolean;
  onProjectUpdated: (project: WorkProject) => void;
}> = ({ project, canManage, onProjectUpdated }) => {
  const { client, queryClient } = useWorkApi();
  const linksQuery = useProjectLinksQuery(project.id);
  const productsQuery = useProductsQuery();
  const itemsQuery = useProjectItemsQuery(project.id);
  const [links, setLinks] = useState<ProjectProductLinkView[]>([]);
  const [dialog, setDialog] = useState<
    { mode: 'add' } | { mode: 'edit'; link: ProjectProductLinkView } | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [openedVersion, retakeVersion] = useVersionAtOpen(dialog !== null, project.version);

  useEffect(() => {
    if (linksQuery.data) setLinks(linksQuery.data);
  }, [linksQuery.data]);

  const products = productsQuery.isError ? [] : productsQuery.data ?? [];
  const productById = useMemo(() => new Map(products.map((product) => [product.id, product])), [products]);
  const itemById = useMemo(
    () => new Map((itemsQuery.data ?? []).map((item) => [item.id, item])),
    [itemsQuery.data],
  );
  const shownLinks = linksQuery.isError ? [] : links;
  const disabled = !canManage || project.state === 'archived';

  const putLinks = async (next: ProjectProductLinkView[]): Promise<string | null> => {
    setStatus(null);
    try {
      const updated = await client.replaceProjectLinks(project.id, {
        expectedVersion: openedVersion,
        links: payloadFromLinks(next),
      });
      await queryClient.invalidateQueries({ queryKey: ['work'] });
      setLinks(next);
      onProjectUpdated(updated);
      setStatus('Product links saved.');
      return null;
    } catch (err) {
      if (isApiError(err, 'conflict')) {
        try {
          const latest = await client.getProject(project.id);
          onProjectUpdated(latest);
          await queryClient.invalidateQueries({ queryKey: ['work'] });
          await retakeVersion();
          return 'This project changed. The latest links are loaded; review them and try again.';
        } catch (refreshErr) {
          await queryClient.invalidateQueries({ queryKey: ['work'] });
          return formatUserFacingError(
            refreshErr,
            'This project changed and its latest links could not be loaded. Retry.',
          );
        }
      }
      return formatUserFacingError(err, 'The product links could not be saved. Try again.');
    }
  };

  const removeLink = async (link: ProjectProductLinkView) => {
    if (disabled || removing) return;
    setError(null);
    setRemoving(link.productId);
    const next = links.filter((row) => row.productId !== link.productId);
    const problem = await putLinks(next);
    setRemoving(null);
    if (problem) setError(problem);
  };

  const saveDraft = async (draft: LinkDraft, editing: boolean): Promise<string | null> => {
    const nextRow: ProjectProductLinkView = {
      id: editing ? links.find((row) => row.productId === draft.productId)?.id ?? draft.productId : draft.productId,
      productId: draft.productId,
      mode: draft.mode,
      itemIds: draft.mode === 'all' ? [] : [...draft.itemIds],
    };
    const next = editing
      ? links.map((row) => (row.productId === draft.productId ? nextRow : row))
      : [...links, nextRow];
    const problem = await putLinks(next);
    if (problem) return problem;
    setDialog(null);
    return null;
  };

  return (
    <section aria-labelledby="project-product-links-heading" className="space-y-3 rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 id="project-product-links-heading" className="text-sm font-semibold text-foreground">
            Product links
          </h3>
          <p className="mt-0.5 text-xs text-fg-3">
            A link brings in all of this project's work or only the items you choose. Removing it keeps release history.
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled || linksQuery.isError}
          onClick={() => {
            setError(null);
            setDialog({ mode: 'add' });
          }}
        >
          Add product link
        </Button>
      </div>

      <InlineAlert>{error}</InlineAlert>
      {status && <StatusNote>{status}</StatusNote>}
      {disabled && project.state !== 'archived' && (
        <p className="text-xs text-fg-3" role="status">
          Read only · Only the project lead, an organization admin, or the owner team lead can change product links.
        </p>
      )}

      {linksQuery.isPending ? (
        <LoadingState label="Loading product links…" />
      ) : linksQuery.isError ? (
        <ErrorState
          denied={isApiError(linksQuery.error) && (linksQuery.error.status === 403 || linksQuery.error.status === 404)}
          message={
            isApiError(linksQuery.error) && (linksQuery.error.status === 403 || linksQuery.error.status === 404)
              ? 'This project is unavailable for your current access.'
              : formatUserFacingError(linksQuery.error, 'Product links could not be loaded. Try again.')
          }
          onRetry={() => void linksQuery.refetch()}
        />
      ) : shownLinks.length === 0 ? (
        <EmptyState>This project has no linked products yet.</EmptyState>
      ) : (
        <ul aria-label="Linked products" className="divide-y divide-border border-y border-border">
          {shownLinks.map((link) => {
            const product = productById.get(link.productId);
            const name = product?.name ?? 'Linked product';
            return (
              <li key={link.productId} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 py-3">
                <div className="min-w-[180px] flex-1">
                  <p className="truncate text-sm font-medium text-foreground">{name}</p>
                  <p className="mt-0.5 text-xs text-fg-3">
                    {link.mode === 'all'
                      ? 'All current and future work'
                      : `Selected items · ${link.itemIds.length}`}
                    {link.mode === 'selected' && link.itemIds.length > 0 && (
                      <span className="block truncate">
                        {link.itemIds
                          .slice(0, 4)
                          .map((id) => {
                            const item = itemById.get(id);
                            return item ? `${item.key} · ${item.title}` : 'Visible item';
                          })
                          .join(', ')}
                        {link.itemIds.length > 4 ? '…' : ''}
                      </span>
                    )}
                  </p>
                </div>
                <Badge tone={link.mode === 'all' ? 'blue' : 'purple'}>
                  {link.mode === 'all' ? 'All work' : 'Selected'}
                </Badge>
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={disabled || Boolean(removing)}
                    aria-label={`Edit link to ${name}`}
                    onClick={() => {
                      setError(null);
                      setDialog({ mode: 'edit', link });
                    }}
                  >
                    Edit
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={disabled || Boolean(removing)}
                    aria-label={`Remove link to ${name}`}
                    onClick={() => void removeLink(link)}
                  >
                    {removing === link.productId ? 'Removing…' : 'Remove'}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {dialog && (
        <LinkEditorDialog
          key={dialog.mode === 'edit' ? `edit-${dialog.link.productId}` : 'add'}
          mode={dialog.mode}
          link={dialog.mode === 'edit' ? dialog.link : undefined}
          products={products}
          productsLoading={productsQuery.isPending}
          productsError={productsQuery.isError ? formatUserFacingError(productsQuery.error, 'Products could not be loaded.') : null}
          onRetryProducts={() => void productsQuery.refetch()}
          existingProductIds={new Set(links.map((row) => row.productId))}
          itemsQuery={itemsQuery}
          onClose={() => setDialog(null)}
          onSave={saveDraft}
        />
      )}
    </section>
  );
};

const LinkEditorDialog: React.FC<{
  mode: 'add' | 'edit';
  link?: ProjectProductLinkView;
  products: { id: string; name: string; isArchived: boolean }[];
  productsLoading: boolean;
  productsError: string | null;
  onRetryProducts: () => void;
  existingProductIds: ReadonlySet<string>;
  itemsQuery: ReturnType<typeof useProjectItemsQuery>;
  onClose: () => void;
  onSave: (draft: LinkDraft, editing: boolean) => Promise<string | null>;
}> = ({
  mode,
  link,
  products,
  productsLoading,
  productsError,
  onRetryProducts,
  existingProductIds,
  itemsQuery,
  onClose,
  onSave,
}) => {
  const options = useMemo(
    () => products.filter((product) => !product.isArchived && !existingProductIds.has(product.id)),
    [products, existingProductIds],
  );
  const [productId, setProductId] = useState(link?.productId ?? '');
  const [modeValue, setModeValue] = useState(link?.mode ?? 'all');
  const [selectedIds, setSelectedIds] = useState<string[]>(link?.itemIds ?? []);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const items = itemsQuery.isError ? [] : itemsQuery.data ?? [];
  const editing = mode === 'edit';
  const selectedProductName = editing
    ? products.find((product) => product.id === link?.productId)?.name ?? 'Linked product'
    : products.find((product) => product.id === productId)?.name ?? '';

  const toggleItem = (itemId: string) =>
    setSelectedIds((prev) =>
      prev.includes(itemId) ? prev.filter((id) => id !== itemId) : [...prev, itemId],
    );

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    const chosen = editing ? link?.productId ?? '' : productId;
    if (!chosen) {
      setError('Choose a product to link.');
      return;
    }
    if (!editing && !options.some((product) => product.id === chosen)) {
      setError('Choose an active unlinked product you can see.');
      return;
    }
    if (!['all', 'selected'].includes(modeValue)) {
      setError('Choose a contribution scope.');
      return;
    }
    if (modeValue === 'selected' && selectedIds.length === 0) {
      setError('Select at least one visible item for this product link.');
      return;
    }
    setPending(true);
    const problem = await onSave(
      {
        productId: chosen,
        mode: modeValue,
        itemIds: modeValue === 'all' ? [] : selectedIds,
      },
      editing,
    );
    setPending(false);
    if (problem) setError(problem);
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent
        title={editing ? 'Edit product link' : 'Add product link'}
        description={
          editing
            ? selectedProductName
            : 'Choose an active product you can manage. Existing hidden links are never dropped by this edit.'
        }
        className={dialogContentClass}
      >
        <form onSubmit={submit} noValidate className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <InlineAlert>{error}</InlineAlert>
            {editing ? (
              <p className="text-sm font-medium text-foreground">{selectedProductName}</p>
            ) : (
              <Field
                label="Product"
                htmlFor="link-editor-product"
                error={productsError ?? undefined}
                hint={productsLoading ? 'Loading products…' : undefined}
              >
                {productsError ? (
                  <Button type="button" variant="outline" size="sm" onClick={onRetryProducts}>
                    Retry products
                  </Button>
                ) : (
                  <select
                    id="link-editor-product"
                    value={productId}
                    disabled={productsLoading || pending}
                    onChange={(event) => setProductId(event.target.value)}
                    className={selectClass}
                  >
                    <option value="">Choose a product</option>
                    {options.map((product) => (
                      <option key={product.id} value={product.id}>
                        {product.name}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            )}

            <Field label="Contribution to product" htmlFor="link-editor-mode">
              <select
                id="link-editor-mode"
                value={modeValue}
                disabled={pending}
                onChange={(event) => setModeValue(event.target.value)}
                className={selectClass}
              >
                <option value="all">All current and future items</option>
                <option value="selected">Selected items only</option>
              </select>
            </Field>

            {modeValue === 'selected' && (
              <fieldset className="space-y-2">
                <legend className="text-xs font-medium text-fg-2">Selected items</legend>
                <p className="text-xs text-fg-3">
                  Choose at least one visible item from this project. Selecting an Epic does not select its children.
                </p>
                {itemsQuery.isPending ? (
                  <LoadingState label="Loading project items…" className="py-2" />
                ) : itemsQuery.isError ? (
                  <div className="space-y-2">
                    <InlineAlert>
                      {formatUserFacingError(itemsQuery.error, 'Project items could not be loaded.')}
                    </InlineAlert>
                    <Button type="button" variant="outline" size="sm" onClick={() => void itemsQuery.refetch()}>
                      Retry items
                    </Button>
                  </div>
                ) : items.length === 0 ? (
                  <p className="rounded-md border border-dashed border-border px-3 py-3 text-xs text-fg-3">
                    No visible items are available in this project yet.
                  </p>
                ) : (
                  <div className="max-h-56 space-y-1 overflow-y-auto rounded-lg border border-border p-1">
                    {items.map((item) => (
                      <label
                        key={item.id}
                        htmlFor={`link-editor-item-${item.id}`}
                        className="flex min-h-9 cursor-pointer items-start gap-2.5 rounded-md px-2 py-1.5 text-sm text-foreground hover:bg-hover"
                      >
                        <input
                          id={`link-editor-item-${item.id}`}
                          type="checkbox"
                          checked={selectedIds.includes(item.id)}
                          disabled={pending}
                          onChange={() => toggleItem(item.id)}
                          className={checkboxClass}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium">
                            {item.key} · {item.title}
                          </span>
                          <span className="block text-xs text-fg-3">
                            {item.typeKey} · {item.category}
                          </span>
                        </span>
                      </label>
                    ))}
                  </div>
                )}
              </fieldset>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border bg-muted/35 px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={pending}>
              {pending ? 'Saving link…' : 'Save link'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
