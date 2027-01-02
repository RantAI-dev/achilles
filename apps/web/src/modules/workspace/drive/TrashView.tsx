import React, { useState } from 'react';
import { Menu } from '@base-ui/react/menu';
import { MoreHorizontal, RotateCcw, Trash2 } from 'lucide-react';
import { formatMutationError } from '../../../api/errors';
import type { AssetResponse, SpaceResponse } from '../../../api/clients/workspace';
import { useRestoreAsset } from '../../../api/queries/useWorkspaceTrash';
import { Button } from '../../../components/ui/button';
import { isClosedKind } from '../../../lib/closedKinds';
import { useAchilles } from '../../../store/AchillesContext';
import { AssetKindIcon, fullDateLabel, placeLabel } from './driveCells';
import { mayRestoreAsset } from './driveTypes';
import { EmptyTrashDialog } from './EmptyTrashDialog';
import { PurgeAssetDialog } from './PurgeAssetDialog';

interface TrashViewProps {
  assets: AssetResponse[];
  currentUserId: string;
  spacesById: ReadonlyMap<string, SpaceResponse>;
  onOpen: (assetId: string) => void;
  /** Whether a search text or a type filter is set, so an empty page can say why. */
  hasFilters?: boolean;
  onClearFilters?: () => void;
  hasMore: boolean;
  isFetchingNextPage: boolean;
  onShowMore: () => void;
}

const menuItemClass =
  'flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent';

/** One trashed row's place: its Space when the caller can see it, else the owner's Drive label. */
function trashedPlace(asset: AssetResponse, currentUserId: string): string {
  return asset.space?.name ?? placeLabel(asset.owner.id, currentUserId);
}

/**
 * The Trash list: the server's newest-first page, with where each file was, when it was deleted
 * and when it goes forever. Restore needs no confirm; Delete forever and Empty Trash do. Opening
 * a row shows its trashed state, never the editor.
 */
export const TrashView: React.FC<TrashViewProps> = ({
  assets,
  currentUserId,
  spacesById,
  onOpen,
  hasFilters = false,
  onClearFilters,
  hasMore,
  isFetchingNextPage,
  onShowMore,
}) => {
  const { showToast } = useAchilles();
  const restore = useRestoreAsset();
  const [purging, setPurging] = useState<AssetResponse | null>(null);
  const [emptyTrashOpen, setEmptyTrashOpen] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  const handleRestore = (asset: AssetResponse) => {
    if (restoringId !== null) return;
    setRestoringId(asset.id);
    void restore
      .mutateAsync(asset.id)
      .catch((err) => showToast('Could not restore file', formatMutationError(err), 'info'))
      .finally(() => setRestoringId(null));
  };

  return (
    <div>
      <div className="mb-3 flex items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          {assets.length === 0 && !hasFilters
            ? 'Nothing here is waiting to be deleted forever.'
            : 'Files here are deleted forever after 30 days, or sooner with Delete forever.'}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="shrink-0"
          disabled={assets.length === 0 && !hasFilters}
          onClick={() => setEmptyTrashOpen(true)}
        >
          <Trash2 className="h-3.5 w-3.5" />
          Empty Trash
        </Button>
      </div>

      {assets.length === 0 ? (
        hasFilters ? (
          <div className="py-16 text-center space-y-3">
            <p className="text-sm font-medium text-foreground">No files in Trash match</p>
            <p className="text-sm text-muted-foreground">Try a different search or filter.</p>
            {onClearFilters && (
              <div className="flex items-center justify-center gap-2">
                <Button type="button" variant="outline" size="sm" onClick={onClearFilters}>
                  Clear filters
                </Button>
              </div>
            )}
          </div>
        ) : (
          <div className="py-16 text-center space-y-2">
            <p className="text-sm font-medium text-foreground">Trash is empty</p>
            <p className="text-sm text-muted-foreground">Files you move to Trash will appear here.</p>
          </div>
        )
      ) : (
        <div className="w-full rounded-lg border border-border bg-card overflow-hidden">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-muted/40 border-b border-border text-xs font-medium text-muted-foreground">
                <th className="py-2.5 pl-4 pr-4 font-medium">Name</th>
                <th className="py-2.5 px-4 font-medium w-52 hidden md:table-cell">Deleted</th>
                <th className="py-2.5 px-4 font-medium w-64 hidden lg:table-cell">Deleted forever on</th>
                <th className="py-2.5 pl-4 pr-4 font-medium w-auto sm:w-56 text-right">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/70">
              {assets.map((a) => (
                <tr
                  key={a.id}
                  onClick={() => onOpen(a.id)}
                  className="group hover:bg-muted/35 transition-colors duration-150 cursor-pointer"
                >
                  <td className="py-3 pl-4 pr-4 w-full max-w-0 sm:w-auto sm:max-w-none">
                    <div className="flex items-center gap-3 min-w-0">
                      <AssetKindIcon kind={a.kind} />
                      <span className="text-sm font-medium text-foreground truncate group-hover:text-primary transition-colors">
                        {a.title}
                      </span>
                      <span className="hidden sm:inline-flex items-center rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground shrink-0 max-w-[160px]">
                        <span className="truncate">{trashedPlace(a, currentUserId)}</span>
                      </span>
                    </div>
                  </td>
                  <td className="py-3 px-4 text-xs text-muted-foreground tabular-nums hidden md:table-cell">
                    {a.trashedAt ? fullDateLabel(a.trashedAt) : '—'}
                  </td>
                  <td className="py-3 px-4 text-xs text-muted-foreground tabular-nums hidden lg:table-cell">
                    {a.purgeAt ? fullDateLabel(a.purgeAt) : '—'}
                  </td>
                  <td className="py-3 pl-4 pr-4 text-right" onClick={(e) => e.stopPropagation()}>
                    {mayRestoreAsset(a, spacesById) && (
                      <>
                        {/* From `sm` up the two named buttons fit; below it they would squeeze
                            the name to a few characters, so one menu trigger stands in. */}
                        <div className="hidden sm:inline-flex items-center justify-end gap-1.5">
                          {!isClosedKind(a.kind) && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={restore.isPending && restoringId === a.id}
                              onClick={() => handleRestore(a)}
                            >
                              Restore
                            </Button>
                          )}
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="text-destructive hover:text-destructive"
                            onClick={() => setPurging(a)}
                          >
                            Delete forever
                          </Button>
                        </div>
                        <Menu.Root>
                          <Menu.Trigger
                            aria-label={`More actions for ${a.title}`}
                            className="inline-flex sm:hidden h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]"
                          >
                            <MoreHorizontal className="h-4 w-4" />
                          </Menu.Trigger>
                          <Menu.Portal>
                            <Menu.Positioner sideOffset={4} align="end" className="z-50">
                              <Menu.Popup className="w-48 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
                                {!isClosedKind(a.kind) && (
                                  <Menu.Item
                                    disabled={restore.isPending && restoringId === a.id}
                                    onClick={() => handleRestore(a)}
                                    className={menuItemClass}
                                  >
                                    <RotateCcw className="h-4 w-4 text-muted-foreground" />
                                    <span>Restore</span>
                                  </Menu.Item>
                                )}
                                <Menu.Item onClick={() => setPurging(a)} className={menuItemClass}>
                                  <Trash2 className="h-4 w-4 text-destructive" />
                                  <span className="text-destructive">Delete forever</span>
                                </Menu.Item>
                              </Menu.Popup>
                            </Menu.Positioner>
                          </Menu.Portal>
                        </Menu.Root>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {hasMore && (
        <div className="mt-4 flex justify-center">
          <Button type="button" variant="outline" size="sm" disabled={isFetchingNextPage} onClick={onShowMore}>
            Show more
          </Button>
        </div>
      )}

      <PurgeAssetDialog asset={purging} onClose={() => setPurging(null)} />
      <EmptyTrashDialog open={emptyTrashOpen} onClose={() => setEmptyTrashOpen(false)} />
    </div>
  );
};
