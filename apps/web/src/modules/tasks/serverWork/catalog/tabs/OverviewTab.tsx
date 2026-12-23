import { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, FolderKanban, Pencil, Rocket } from 'lucide-react';
import { Button } from '../../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../../components/ui/dialog';
import { formatUserFacingError, isApiError } from '../../../../../api/errors';
import type { WorkProduct } from '../../../../../api/clients/work/contexts';
import { canManageProductCandidate, findUser, useDirectoryIdentity } from '../../contexts/identity';
import type { ServerNavigation } from '../../contract';
import {
  useAreasQuery,
  useCatalogApi,
  useFeaturesQuery,
  useIdempotencyKey,
  useLinkedProjects,
  useProductWorkQuery,
  useReleasesQuery,
} from '../data';
import { countOf } from '../../items/labels';
import {
  EmptyState,
  ErrorState,
  Field,
  InlineAlert,
  KeyValue,
  LoadingState,
  ReadOnlyNotice,
  StatusNote,
  dialogContentClass,
  formatOn,
  inputClass,
  textareaClass,
} from '../ui';

export function OverviewTab({ product, open }: { product: WorkProduct; open: ServerNavigation['open'] }) {
  const { currentUser, users, isGuest, isAdmin } = useDirectoryIdentity();
  const canManage = !isGuest && !product.isArchived && canManageProductCandidate(currentUser, product);
  const [editing, setEditing] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const areas = useAreasQuery(product.id);
  const features = useFeaturesQuery(product.id, false);
  const work = useProductWorkQuery(product.id);
  const linked = useLinkedProjects(product.id);
  const releases = useReleasesQuery(product.id);
  const owner = findUser(users, product.ownerId);

  const openWork = useMemo(
    () =>
      (work.data ?? []).filter(
        (item) => !item.isArchived && item.category !== 'done' && item.category !== 'declined',
      ).length,
    [work.data],
  );
  const planned = useMemo(
    () =>
      (releases.data ?? [])
        .filter((release) => release.status === 'planned')
        .slice()
        .sort((a, b) => (a.plannedOn ?? '').localeCompare(b.plannedOn ?? '') || a.id.localeCompare(b.id)),
    [releases.data],
  );

  return (
    <div className="min-w-0 space-y-4 p-4 md:px-6">
      {product.isArchived && (
        <ReadOnlyNotice>Archived. This product and its strategy history are read-only.</ReadOnlyNotice>
      )}
      <div className="grid min-w-0 gap-x-8 gap-y-5 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
      <div className="min-w-0 space-y-4">
        <section aria-label="Product strategy" className="min-w-0 border-b border-border pb-5 last:border-b-0 last:pb-0">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-foreground">Product strategy</h2>
            {canManage && (
              <Button type="button" variant="ghost" className="text-link hover:text-link" size="sm" onClick={() => { setStatus(null); setEditing(true); }}>
                <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                Edit strategy
              </Button>
            )}
          </div>
          <div className="space-y-3">
            <div>
              <h3 className="text-lg font-semibold tracking-[-0.02em] text-foreground">
                {product.vision || `${product.name} strategy not set`}
              </h3>
              <p className="mt-1 text-[13px] text-fg-2">
                {product.audience || 'Add the audience this product serves.'}
              </p>
            </div>
            <dl className="divide-y divide-border/80">
              <KeyValue label="Areas">
                {areas.isSuccess ? areas.data.length : areas.isError ? '—' : 'Loading…'}
              </KeyValue>
              <KeyValue label="Features">
                {features.isSuccess ? features.data.length : features.isError ? '—' : 'Loading…'}
              </KeyValue>
              <KeyValue label="Visibility">
                {product.visibility === 'private' ? 'Private' : 'Company'}
              </KeyValue>
            </dl>
          </div>
        </section>

        <section aria-label="Delivery" className="min-w-0 border-b border-border pb-5 last:border-b-0 last:pb-0">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-foreground">Delivery</h2>
            <Button
              type="button"
              variant="ghost" className="text-link hover:text-link"
              size="sm"
              onClick={() => open({ kind: 'product', id: product.id, tab: 'projects' })}
            >
              All projects
              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>
          {linked.isPending ? (
            <LoadingState label="Loading linked projects…" />
          ) : linked.isError ? (
            <ErrorState
              error={linked.error}
              fallback="Linked projects could not be loaded."
              onRetry={() => void linked.refetch()}
            />
          ) : linked.entries.length === 0 ? (
            <EmptyState
              action={
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => open({ kind: 'product', id: product.id, tab: 'projects' })}
                >
                  Open Projects
                </Button>
              }
            >
              No linked projects yet. Link an existing project in Projects to include its work in this product.
            </EmptyState>
          ) : (
            <ul className="space-y-1">
              {linked.entries
                .filter((entry) => entry.project.state !== 'archived')
                .map(({ project, mode, itemIds }) => (
                  <li key={project.id}>
                    <button
                      type="button"
                      onClick={() => open({ kind: 'project', id: project.id, tab: 'overview' })}
                      className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-2 text-left hover:bg-hover/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      <FolderKanban className="h-4 w-4 shrink-0 text-fg-3" aria-hidden="true" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium text-foreground">
                          {project.name}
                        </span>
                        <span className="block truncate text-[11px] text-fg-3">
                          {project.key} · {mode === 'all' ? 'All work' : `Selected · ${itemIds.length}`}
                          {project.targetOn ? ` · ${formatOn(project.targetOn)}` : ''}
                        </span>
                      </span>
                      <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
                    </button>
                  </li>
                ))}
            </ul>
          )}
        </section>
      </div>

      <div className="min-w-0 space-y-4 lg:border-l lg:border-border lg:pl-8">
        <section aria-label="Ownership" className="min-w-0 border-b border-border pb-5 last:border-b-0 last:pb-0">
          <h2 className="mb-3 text-sm font-semibold text-foreground">Ownership</h2>
          <dl className="divide-y divide-border/80">
            <KeyValue label="Product owner">{owner?.name ?? '—'}</KeyValue>
            <KeyValue label="Open work">
              {work.isPending ? (
                'Loading…'
              ) : work.isError ? (
                '—'
              ) : (
                <button
                  type="button"
                  onClick={() => open({ kind: 'product', id: product.id, tab: 'work' })}
                  className="inline-flex items-center gap-1 text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  {openWork}
                  <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </KeyValue>
            <KeyValue label="Your access">
              {isAdmin ? 'Organization admin' : canManage ? 'Product manager' : 'View only'}
            </KeyValue>
          </dl>
        </section>

        <section aria-label="Upcoming releases" className="min-w-0 border-b border-border pb-5 last:border-b-0 last:pb-0">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-foreground">Upcoming releases</h2>
            <Button
              type="button"
              variant="ghost" className="text-link hover:text-link"
              size="sm"
              onClick={() => open({ kind: 'product', id: product.id, tab: 'releases' })}
            >
              Releases
            </Button>
          </div>
          {releases.isPending ? (
            <LoadingState label="Loading releases…" />
          ) : releases.isError ? (
            <ErrorState error={releases.error} fallback="Releases could not be loaded." onRetry={() => void releases.refetch()} />
          ) : planned.length === 0 ? (
            <p className="text-[13px] text-fg-3">No planned releases.</p>
          ) : (
            <ul className="space-y-1">
              {planned.map((release) => (
                <li key={release.id}>
                  <button
                    type="button"
                    onClick={() => open({ kind: 'product', id: product.id, tab: 'releases' })}
                    className="flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-2 text-left hover:bg-hover/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <Rocket className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-medium text-foreground">
                        {release.name}
                      </span>
                      <span className="block text-[11px] text-fg-3">
                        {formatOn(release.plannedOn)} · {countOf(release.itemIds.length, 'work item')}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
        {status && <StatusNote>{status}</StatusNote>}
      </div>
      </div>

      {editing && (
        <StrategyDialog
          product={product}
          onClose={() => setEditing(false)}
          onSaved={(saved) => {
            setEditing(false);
            setStatus(saved.isArchived ? 'Product archived.' : 'Strategy saved.');
          }}
        />
      )}
    </div>
  );
}

function StrategyDialog({
  product,
  onClose,
  onSaved,
}: {
  product: WorkProduct;
  onClose: () => void;
  onSaved: (product: WorkProduct) => void;
}) {
  const { contexts, invalidate } = useCatalogApi();
  const keys = useIdempotencyKey();
  const [name, setName] = useState(product.name);
  const [vision, setVision] = useState(product.vision);
  const [audience, setAudience] = useState(product.audience);
  const [version, setVersion] = useState(product.version);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    setName(product.name);
    setVision(product.vision);
    setAudience(product.audience);
    setVersion(product.version);
  }, [product.id, product.version, product.name, product.vision, product.audience]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError('Enter a product name.');
      return;
    }
    setError(null);
    const changes = {
      ...(trimmed !== product.name ? { name: trimmed } : {}),
      ...(vision.trim() !== product.vision ? { vision: vision.trim() } : {}),
      ...(audience.trim() !== product.audience ? { audience: audience.trim() } : {}),
    };
    if (Object.keys(changes).length === 0) {
      onClose();
      return;
    }
    setPending(true);
    try {
      const saved = await contexts.patchProduct(product.id, { expectedVersion: version, changes });
      keys.reset();
      void invalidate();
      onSaved(saved);
    } catch (err) {
      if (isApiError(err, 'conflict')) {
        try {
          const latest = await contexts.getProduct(product.id);
          setVersion(latest.version);
          setError('This product changed. The latest version is loaded; review your draft and save again.');
          void invalidate();
        } catch (refreshErr) {
          setError(formatUserFacingError(refreshErr, 'The latest product could not be loaded. Retry.'));
        }
      } else {
        setError(formatUserFacingError(err, 'The strategy could not be saved. Try again.'));
      }
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent
        title="Edit strategy"
        description="Update the product name, vision and audience. Saved changes keep a new version."
        className={dialogContentClass}
      >
        <form aria-label="Edit strategy" onSubmit={submit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <InlineAlert>{error}</InlineAlert>
            <Field label="Product name" htmlFor="strategy-name">
              <input id="strategy-name" value={name} disabled={pending} onChange={(e) => setName(e.target.value)} className={inputClass} />
            </Field>
            <Field label="Vision" htmlFor="strategy-vision">
              <textarea id="strategy-vision" value={vision} disabled={pending} rows={3} onChange={(e) => setVision(e.target.value)} className={textareaClass} />
            </Field>
            <Field label="Audience" htmlFor="strategy-audience">
              <input id="strategy-audience" value={audience} disabled={pending} onChange={(e) => setAudience(e.target.value)} className={inputClass} />
            </Field>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={pending}>
              {pending ? 'Saving…' : 'Save strategy'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
