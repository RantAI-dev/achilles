import React, { useState } from 'react';
import { Plus, Rocket } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { ReleaseFormDialog } from './ReleaseFormDialog';
import { ReleaseDetailDialog } from './ReleaseDetailDialog';
import { Badge, EmptyState, formatDate } from '../ui/shared';
import type { TabBase } from '../ui/types';

export const ReleasesTab: React.FC<
  TabBase & {
    onOpenFeature: (id: string) => void;
    onNavigateTab: (tab: string) => void;
  }
> = (props) => {
  const { workspace, canManage, archived } = props;
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const editing = editingId
    ? workspace.releases.find((release) => release.id === editingId)
    : undefined;
  const sorted = [...workspace.releases].sort((a, b) =>
    (b.releasedAt ?? b.plannedDate).localeCompare(a.releasedAt ?? a.plannedDate)
  );
  const planned = sorted.filter((release) => release.status === 'Planned');
  const released = sorted.filter((release) => release.status === 'Released');

  const list = (items: typeof sorted, empty: string) =>
    items.length === 0 ? (
      <p className="rounded-lg border border-dashed border-border px-3 py-5 text-center text-xs text-muted-foreground">
        {empty}
      </p>
    ) : (
      <div className="min-w-0 divide-y divide-border rounded-lg border border-border bg-card">
        {items.map((release) => (
          <button
            key={release.id}
            type="button"
            onClick={() => setSelectedId(release.id)}
            className="flex min-w-0 w-full items-start gap-2.5 px-3 py-3 text-left outline-none hover:bg-hover/60 focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <Rocket className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium text-foreground">
                {release.snapshot?.name ?? release.name}
              </span>
              <span className="mt-0.5 block text-[11px] text-muted-foreground">
                {formatDate(release.releasedAt ?? release.plannedDate)} · {release.itemIds.length} work items
              </span>
            </span>
            <Badge tone={release.status === 'Released' ? 'green' : 'purple'}>
              {release.status}
            </Badge>
          </button>
        ))}
      </div>
    );

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex min-w-0 flex-wrap items-end justify-between gap-2">
        <h2 className="text-base font-semibold tracking-[-0.01em] text-foreground">Releases</h2>
        <Button
          type="button"
          size="sm"
          disabled={!canManage || archived}
          title={!canManage ? 'View only — ask a product manager to plan releases.' : undefined}
          onClick={() => setCreating(true)}
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          Plan release
        </Button>
      </div>

      {sorted.length === 0 ? (
        <EmptyState
          title="No releases planned"
          description="Plan a release from visible, completed product work. Confirmed versions keep an immutable snapshot."
          action={
            <Button type="button" size="sm" disabled={!canManage || archived} onClick={() => setCreating(true)}>
              Plan release
            </Button>
          }
        />
      ) : (
        <div className="space-y-4">
          <section className="min-w-0 space-y-2">
            <h3 className="text-[13px] font-semibold text-foreground">
              Planned <span className="font-normal tabular-nums text-muted-foreground">{planned.length}</span>
            </h3>
            {list(planned, 'No planned versions.')}
          </section>
          <section className="min-w-0 space-y-2">
            <h3 className="text-[13px] font-semibold text-foreground">
              Released <span className="font-normal tabular-nums text-muted-foreground">{released.length}</span>
            </h3>
            {list(released, 'No released versions.')}
          </section>
        </div>
      )}

      {creating && (
        <ReleaseFormDialog
          {...props}
          dialogOpen={creating}
          onClose={() => setCreating(false)}
          onSaved={(id) => setSelectedId(id)}
        />
      )}
      {editingId && editing && (
        <ReleaseFormDialog
          {...props}
          dialogOpen={!!editing}
          onClose={() => setEditingId(null)}
          editing={editing}
          onSaved={(id) => {
            setEditingId(null);
            setSelectedId(id);
          }}
        />
      )}
      {selectedId && (
        <ReleaseDetailDialog
          {...props}
          releaseId={selectedId}
          onClose={() => setSelectedId(null)}
          onEdit={(id) => {
            setSelectedId(null);
            setEditingId(id);
          }}
        />
      )}
    </div>
  );
};
