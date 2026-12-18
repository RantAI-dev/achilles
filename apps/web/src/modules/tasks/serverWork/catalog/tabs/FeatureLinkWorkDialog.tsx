import { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { Button } from '../../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../../components/ui/dialog';
import { formatUserFacingError, isApiError, isRefused } from '../../../../../api/errors';
import { useCatalogApi, useProductWorkQuery } from '../data';
import {
  EmptyState,
  ErrorState,
  InlineAlert,
  LoadingState,
  dialogContentClass,
  formatOn,
  inputClass,
} from '../ui';

export function FeatureLinkWorkDialog({
  productId,
  featureId,
  excludedIds,
  onClose,
  onLinked,
}: {
  productId: string;
  featureId: string;
  excludedIds: readonly string[];
  onClose: () => void;
  onLinked: () => void;
}) {
  const { items, invalidate } = useCatalogApi();
  const work = useProductWorkQuery(productId);
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);

  const excluded = useMemo(() => new Set(excludedIds), [excludedIds]);
  const term = query.trim().toLowerCase();
  const candidates = useMemo(
    () =>
      (work.data ?? [])
        .filter((item) => !item.isArchived && !excluded.has(item.id))
        .filter((item) => !term || item.key.toLowerCase().includes(term) || item.title.toLowerCase().includes(term))
        .slice()
        .sort((a, b) => a.key.localeCompare(b.key) || a.id.localeCompare(b.id)),
    [work.data, excluded, term],
  );

  const link = async (itemId: string, key: string) => {
    if (pendingId) return;
    setError(null);
    setStatus(null);
    setPendingId(itemId);
    try {
      const detail = await items.getWorkItem(itemId);
      if (detail.featureIds.includes(featureId)) {
        setStatus(`${key} is already linked.`);
        return;
      }
      await items.replaceWorkItemLinks(itemId, {
        expectedVersion: detail.version,
        productIds: detail.productIds,
        featureIds: [...new Set([...detail.featureIds, featureId])],
        blockedByIds: detail.blockedByIds,
        relatedIds: detail.relatedIds,
        duplicateOfId: detail.duplicateOfId ?? null,
      });
      void invalidate();
      onLinked();
      onClose();
    } catch (err) {
      if (isApiError(err, 'conflict')) {
        setError('This work item changed. Its latest version is loaded; try linking again.');
        void invalidate();
      } else if (isRefused(err)) {
        setError('This work item is unavailable for your current access.');
      } else {
        setError(formatUserFacingError(err, 'The work item could not be linked. Try again.'));
      }
    } finally {
      setPendingId(null);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !pendingId && onClose()}>
      <DialogContent
        title="Link existing work"
        description="Attribution links this feature to product work. Other product, blocker and related links are preserved."
        className={dialogContentClass}
      >
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="space-y-3 border-b border-border px-5 py-3">
            <InlineAlert>{error}</InlineAlert>
            {status && <p role="status" className="text-xs text-fg-2">{status}</p>}
            <label className="relative block">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-3" aria-hidden="true" />
              <input
                type="search"
                value={query}
                aria-label="Search product work"
                placeholder="Search key or title"
                onChange={(event) => setQuery(event.target.value)}
                className={`${inputClass} pl-8`}
              />
            </label>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3">
            {work.isPending ? (
              <LoadingState label="Loading product work…" />
            ) : work.isError ? (
              <ErrorState error={work.error} fallback="Product work could not be loaded." onRetry={() => void work.refetch()} />
            ) : candidates.length === 0 ? (
              <EmptyState>No visible product work matches. Close to search again after clearing filters.</EmptyState>
            ) : (
              <ul className="divide-y divide-border">
                {candidates.map((item) => (
                  <li key={item.id} className="flex min-w-0 flex-wrap items-center gap-2 py-2.5">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[13px] font-medium text-foreground">
                        <span className="mr-1.5 text-xs tabular-nums text-fg-3">{item.key}</span>
                        {item.title}
                      </p>
                      <p className="text-[11px] text-fg-3">
                        {item.typeKey} · {item.category}
                        {item.dueOn ? ` · Due ${formatOn(item.dueOn)}` : ''}
                        {item.isBlocked ? ' · Blocked' : ''}
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={Boolean(pendingId)}
                      aria-label={`Link ${item.key}`}
                      onClick={() => void link(item.id, item.key)}
                    >
                      {pendingId === item.id ? 'Linking…' : 'Link'}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="flex justify-end border-t border-border px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={Boolean(pendingId)} onClick={onClose}>
              Close
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
