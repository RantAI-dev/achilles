import React, { useEffect, useState } from 'react';
import { Command, defaultFilter } from 'cmdk';
import { useAccess } from '../../api/AccessProvider';
import { useSessionEpoch } from '../../api/RuntimeProvider';
import type { AssetResponse } from '../../api/clients/workspace';
import { useRecentWorkspaceAssets } from '../../api/queries/useRecentWorkspaceAssets';
import type { TaskProject } from '../../types/achilles';
import { AssetKindIcon, ModifiedLabel, placeLabel } from '../../modules/workspace/drive/driveCells';
import { useAssetProjectLinks } from '../../modules/workspace/drive/projectLinks';

/** Marks a file row's value so the palette filter can tell it from cmdk-filtered rows. */
export const ASSET_VALUE_PREFIX = 'asset:';

/**
 * The palette's filter: file rows always pass, because the server already searched them —
 * a hit can rest on a word that is not in the title. Every other group keeps cmdk's scoring.
 */
export function paletteValueFilter(value: string, search: string, keywords?: string[]): number {
  return value.startsWith(ASSET_VALUE_PREFIX) ? 1 : defaultFilter(value, search, keywords);
}

const GROUP_CLASS =
  '[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground';
const ITEM_CLASS =
  'flex items-center justify-between gap-3 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground';

interface CommandPaletteFilesProps {
  /** The raw palette input; the server search runs 250 ms after it stops changing. */
  query: string;
  open: boolean;
  currentUserId: string;
  /** The active project scope; applied only where tasks may be shown. */
  scopedProjectId: string | null;
  projectsById: Map<string, TaskProject>;
  onOpen: (assetId: string) => void;
}

/**
 * The palette's Workspace Assets group from the server: typing searches there, an empty field
 * shows the newest files, and the rows it returns are never filtered again by cmdk.
 */
export const CommandPaletteFiles: React.FC<CommandPaletteFilesProps> = ({
  query,
  open,
  currentUserId,
  scopedProjectId,
  projectsById,
  onOpen,
}) => {
  const { canAccess } = useAccess();
  const canWorkspace = canAccess('workspace');
  const canTasks = canAccess('tasks');
  const epoch = useSessionEpoch();
  const projectIdsFor = useAssetProjectLinks();

  // The search box reaches the server 250 ms after typing stops, like the Drive's.
  const [debouncedQ, setDebouncedQ] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);

  const q = debouncedQ === '' ? undefined : debouncedQ;
  const recent = useRecentWorkspaceAssets({ q }, { enabled: open && canWorkspace });

  // While a newer search runs, the rows on screen stay; a persona or close clears them at
  // once, so nobody sees the previous person's files under a new name.
  const [cache, setCache] = useState<{ epoch: number; open: boolean; assets: AssetResponse[] }>({
    epoch,
    open,
    assets: [],
  });
  const keepRows = recent.isPending && cache.epoch === epoch && cache.open === open;
  if (!keepRows && !recent.isPending && cache.assets !== recent.assets) {
    setCache({ epoch, open, assets: recent.assets });
  } else if (cache.epoch !== epoch || cache.open !== open) {
    setCache({ epoch, open, assets: [] });
  }
  const loaded = keepRows ? cache.assets : recent.assets;

  const scopeId = canTasks ? scopedProjectId : null;
  const rows = scopeId
    ? loaded.filter((a) => projectIdsFor(a.id).includes(scopeId))
    : loaded;

  if (!canWorkspace || !open) return null;

  const badgeFor = (asset: AssetResponse) =>
    canTasks
      ? projectIdsFor(asset.id)
          .map((id) => projectsById.get(id))
          .filter((p): p is TaskProject => Boolean(p))
      : [];

  if (rows.length === 0 && recent.error && !recent.isPending) {
    return (
      <Command.Group heading="Workspace Assets" forceMount className={GROUP_CLASS}>
        <div className="px-2.5 py-2 text-xs text-muted-foreground">Couldn’t load files.</div>
      </Command.Group>
    );
  }

  if (rows.length === 0 && !recent.isPending) return null;

  return (
    <div aria-busy={recent.isFetching || undefined}>
      {recent.isFetching && (
        <span role="status" className="sr-only">
          Loading files…
        </span>
      )}
      <Command.Group heading="Workspace Assets" className={GROUP_CLASS}>
        {rows.map((a) => {
          const linked = badgeFor(a);
          const place = a.space?.name ?? placeLabel(a.owner.id, currentUserId);
          return (
            <Command.Item
              key={a.id}
              value={`${ASSET_VALUE_PREFIX}${a.id} ${a.title} ${a.kind} ${place} ${linked
                .map((p) => `${p.key} ${p.name}`)
                .join(' ')}`}
              onSelect={() => onOpen(a.id)}
              className={ITEM_CLASS}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <AssetKindIcon kind={a.kind} />
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <p className="text-sm font-medium text-foreground truncate">{a.title}</p>
                    {linked.slice(0, 2).map((proj) => (
                      <span
                        key={proj.id}
                        className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-semibold shrink-0 ${
                          scopeId === proj.id
                            ? 'border-primary/35 bg-primary/10 text-primary'
                            : 'border-border bg-muted/60 text-muted-foreground'
                        }`}
                      >
                        <span
                          className="h-1.5 w-1.5 rounded-full shrink-0"
                          style={{ backgroundColor: proj.color }}
                        />
                        <span>{proj.key}</span>
                      </span>
                    ))}
                  </div>
                  <p className="text-xs text-muted-foreground truncate">
                    {a.kind.toUpperCase()} · {place}
                  </p>
                </div>
              </div>
              <ModifiedLabel
                updatedAt={a.updatedAt}
                className="shrink-0 text-xs text-muted-foreground tabular-nums"
              />
            </Command.Item>
          );
        })}
        {rows.length === 0 && recent.isPending && (
          // A registered row keeps cmdk's "No results" from showing before the files answer.
          <Command.Item value={`${ASSET_VALUE_PREFIX}loading ${query}`} disabled className={ITEM_CLASS}>
            <span className="text-xs text-muted-foreground">Loading files…</span>
          </Command.Item>
        )}
        {recent.hasPartialError && rows.length > 0 && (
          <div className="px-2.5 py-1.5 text-xs text-muted-foreground">Some files couldn’t load.</div>
        )}
      </Command.Group>
    </div>
  );
};
