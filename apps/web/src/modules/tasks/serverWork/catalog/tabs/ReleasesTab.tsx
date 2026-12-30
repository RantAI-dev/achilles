import { useState } from 'react';
import { Plus, Rocket } from 'lucide-react';
import { Button } from '../../../../../components/ui/button';
import type { WorkProduct } from '../../../../../api/clients/work/contexts';
import type { ReleaseDetail } from '../client';
import { useReleasesQuery } from '../data';
import { countOf } from '../../items/labels';
import type { ServerNavigation } from '../../contract';
import { canManageProductCandidate, findUser, useDirectoryIdentity } from '../../contexts/identity';
import { ReleaseDetailDialog } from './ReleaseDetailDialog';
import { ReleaseFormDialog } from './ReleaseFormDialog';
import {
  Badge,
  EmptyState,
  ErrorState,
  LoadingState,
  ReadOnlyNotice,
  StatusNote,
  formatOn,
  formatTimestamp,
} from '../ui';
import { useNameLabel } from '../../unknownName';

export function ReleasesTab({ product, open }: { product: WorkProduct; open: ServerNavigation['open'] }) {
  const { currentUser, users, isGuest } = useDirectoryIdentity();
  const nameLabel = useNameLabel();
  const releasesQuery = useReleasesQuery(product.id);
  const canManageProduct =
    !isGuest && !product.isArchived && canManageProductCandidate(currentUser, product);
  const [creating, setCreating] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedFallback, setSelectedFallback] = useState<ReleaseDetail | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingFallback, setEditingFallback] = useState<ReleaseDetail | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const releases = (releasesQuery.data ?? []).slice().sort(
    (a, b) =>
      (b.releasedAt ?? b.plannedOn ?? '').localeCompare(a.releasedAt ?? a.plannedOn ?? '') ||
      a.id.localeCompare(b.id),
  );
  const planned = releases.filter((release) => release.status === 'planned');
  const released = releases.filter((release) => release.status === 'released');
  const selected = releases.find((release) => release.id === selectedId) ?? selectedFallback;
  const editing = releases.find((release) => release.id === editingId) ?? editingFallback;

  const row = (release: ReleaseDetail) => {
    const owner = findUser(users, release.ownerId);
    return (
      <button
        key={release.id}
        type="button"
        onClick={() => {
          setSelectedId(release.id);
          setSelectedFallback(release);
        }}
        className="flex w-full min-w-0 items-start gap-2.5 px-3 py-3 text-left hover:bg-hover/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <Rocket className="mt-0.5 h-4 w-4 shrink-0 text-fg-3" aria-hidden="true" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-medium text-foreground">
            {release.snapshot?.releaseName ?? release.name}
          </span>
          <span className="mt-0.5 block text-[11px] text-fg-3">
            {release.status === 'released'
              ? formatTimestamp(release.snapshot?.releasedAt ?? release.releasedAt)
              : formatOn(release.plannedOn)}{' '}
            · {countOf(release.itemIds.length, 'work item')}
            {release.ownerId ? ` · ${nameLabel(release.ownerId, owner?.name)}` : ''}
          </span>
        </span>
        <Badge tone={release.status === 'released' ? 'green' : 'purple'}>
          {release.status === 'released' ? 'Released' : 'Planned'}
        </Badge>
      </button>
    );
  };

  return (
    <div className="min-w-0 space-y-4 p-4 md:px-6">
      <div className="flex min-w-0 flex-wrap items-end justify-between gap-2">
        <h2 className="text-base font-semibold tracking-[-0.01em] text-foreground">Releases</h2>
        <Button type="button" size="sm" disabled={!canManageProduct} onClick={() => setCreating(true)}>
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          Plan release
        </Button>
      </div>
      {product.isArchived ? (
        <ReadOnlyNotice>Archived. Drafts and release history stay readable but cannot be changed.</ReadOnlyNotice>
      ) : !canManageProduct ? (
        <ReadOnlyNotice>
          View only. Ask a product manager to plan releases. A release lead can manage releases assigned to them.
        </ReadOnlyNotice>
      ) : null}
      {status && <StatusNote>{status}</StatusNote>}

      {releasesQuery.isPending ? (
        <LoadingState label="Loading releases…" />
      ) : releasesQuery.isError ? (
        <ErrorState
          error={releasesQuery.error}
          fallback="Releases could not be loaded."
          onRetry={() => void releasesQuery.refetch()}
        />
      ) : releases.length === 0 ? (
        <EmptyState>
          No releases planned. Draft a version from completed product work; a released version keeps its contents.
        </EmptyState>
      ) : (
        <div className="space-y-4">
          <section aria-label="Planned releases" className="min-w-0 space-y-2">
            <h3 className="text-[13px] font-semibold text-foreground">
              Planned <span className="font-normal tabular-nums text-fg-3">{planned.length}</span>
            </h3>
            {planned.length === 0 ? (
              <p className="rounded-md border border-dashed border-border px-3 py-3 text-xs text-fg-3">No planned versions.</p>
            ) : (
              <div className="min-w-0 divide-y divide-border border-y border-border">
                {planned.map(row)}
              </div>
            )}
          </section>
          <section aria-label="Released versions" className="min-w-0 space-y-2">
            <h3 className="text-[13px] font-semibold text-foreground">
              Released <span className="font-normal tabular-nums text-fg-3">{released.length}</span>
            </h3>
            {released.length === 0 ? (
              <p className="rounded-md border border-dashed border-border px-3 py-3 text-xs text-fg-3">No released versions.</p>
            ) : (
              <div className="min-w-0 divide-y divide-border border-y border-border">
                {released.map(row)}
              </div>
            )}
          </section>
        </div>
      )}

      {creating && (
        <ReleaseFormDialog
          product={product}
          onClose={() => setCreating(false)}
          onSaved={(created) => {
            setCreating(false);
            setSelectedId(created.id);
            setSelectedFallback(created);
            setStatus('Release draft created.');
          }}
        />
      )}
      {editing && (
        <ReleaseFormDialog
          key={editing.id}
          product={product}
          editing={editing}
          onClose={() => {
            setEditingId(null);
            setEditingFallback(null);
          }}
          onSaved={(updated) => {
            setEditingId(null);
            setEditingFallback(null);
            setSelectedId(updated.id);
            setSelectedFallback(updated);
            setStatus('Release draft saved.');
          }}
        />
      )}
      {selected && (
        <ReleaseDetailDialog
          key={selected.id}
          product={product}
          release={selected}
          open={open}
          onClose={() => {
            setSelectedId(null);
            setSelectedFallback(null);
          }}
          onEdit={(release) => {
            setSelectedId(null);
            setSelectedFallback(null);
            setEditingId(release.id);
            setEditingFallback(release);
          }}
        />
      )}
    </div>
  );
}
