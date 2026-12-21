import React from 'react';
import { File, Folder, Share2, Star } from 'lucide-react';
import { Tooltip } from '../../../components/ui/tooltip';
import { UserAvatar } from '../../../components/ui/UserAvatar';
import { useAllAssetContent } from '../../../store/assetContent';
import type { AssetResponse, SpaceResponse } from '../../../api/clients/workspace';
import type { BaseRecord, OrgRole, TaskProject, UserProfile } from '../../../types/achilles';
import { AssetThumbnailPreview } from '../components/AssetThumbnailPreview';
import { AiExcludedBadge } from './AiExcludedBadge';
import { AssetMoreMenu } from './AssetMoreMenu';
import { DriveGridThumbnail } from './DriveGridThumbnail';
import { AssetKindIcon, ModifiedLabel, fileSummaryLabel, placeLabel } from './driveCells';
import { toEditorAsset } from './editorAsset';
import { EMPTY_SPACES, mayToggleAssetAiExclusion, mayTrashAsset, type DriveAssetActions } from './driveTypes';

interface DriveFileGridProps {
  assets: AssetResponse[];
  baseRecords: BaseRecord[];
  actions: DriveAssetActions;
  /** Whether project UI may render (the tasks door). */
  showProjects: boolean;
  projectMap: Map<string, TaskProject>;
  projectIdsFor: (assetId: string) => string[];
  /** The directory, by user id, for owner avatars. */
  usersById: Map<string, UserProfile>;
  currentUserId: string;
  /** The caller's Spaces by id, for who may trash a card; empty until they load. */
  spacesById?: ReadonlyMap<string, SpaceResponse>;
  /** The caller's org role, for who may toggle AI exclusion; a member until the caller names one. */
  orgRole?: OrgRole;
  /** Assets whose AI-exclusion PATCH is in flight, so their menu item disables. */
  aiExclusionPendingIds?: ReadonlySet<string>;
}

/** The grid layout of the Drive browser: one card per file, straight from the server. */
export const DriveFileGrid: React.FC<DriveFileGridProps> = ({
  assets,
  baseRecords,
  actions,
  showProjects,
  projectMap,
  projectIdsFor,
  usersById,
  currentUserId,
  spacesById,
  orgRole = 'member',
  aiExclusionPendingIds,
}) => {
  const allContent = useAllAssetContent();
  return (
  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
    {assets.map((a) => {
      const owner = usersById.get(a.owner.id);
      const assetProjects = showProjects
        ? projectIdsFor(a.id)
            .map((pid) => projectMap.get(pid))
            .filter((p): p is TaskProject => Boolean(p))
        : [];
      // The thumbnail takes the editor shape; a plain file has no preview of its own.
      const preview = toEditorAsset(a, allContent[a.id]);
      const summary = a.kind === 'file' ? (a.fileSummary ?? null) : null;
      const typeIcon = (
        <div className="h-full w-full flex items-center justify-center">
          <File className="h-10 w-10 text-muted-foreground/50" aria-hidden="true" />
        </div>
      );
      return (
        <div
          key={a.id}
          onClick={() => actions.open(a.id)}
          className="group rounded-lg border border-border bg-card hover:border-primary/45 hover:shadow-xs overflow-hidden flex flex-col transition-[border-color,box-shadow] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer"
        >
          {/* Thumbnail Preview Stage */}
          <div className="relative h-36 bg-muted/40 border-b border-border/70 px-3 pt-3 overflow-hidden">
            {preview ? (
              <AssetThumbnailPreview asset={preview.asset} baseRecords={baseRecords} />
            ) : summary?.hasThumbnail ? (
              <DriveGridThumbnail
                assetId={a.id}
                versionId={summary.currentVersionId ?? null}
                contentType={summary.contentType}
                fallback={typeIcon}
              />
            ) : (
              typeIcon
            )}

            {/* Floating Hover Actions */}
            <div
              onClick={(e) => e.stopPropagation()}
              className="absolute top-2 right-2 flex items-center gap-0.5 rounded-lg border border-border/80 bg-background/95 backdrop-blur-sm p-0.5 shadow-xs opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity duration-150"
            >
              <Tooltip content={a.isStarred ? 'Unstar' : 'Star'}>
                <button
                  type="button"
                  onClick={() => actions.toggleStar(a)}
                  aria-label={a.isStarred ? 'Unstar file' : 'Star file'}
                  className="h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]"
                >
                  <Star
                    className={`h-3.5 w-3.5 ${
                      a.isStarred ? 'text-amber-400 fill-amber-400' : ''
                    }`}
                  />
                </button>
              </Tooltip>
              {a.access.canShare && (
                <Tooltip content="Share">
                  <button
                    type="button"
                    onClick={() => actions.share(a.id)}
                    aria-label={`Share ${a.title}`}
                    className="h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]"
                  >
                    <Share2 className="h-3.5 w-3.5" />
                  </button>
                </Tooltip>
              )}
              <AssetMoreMenu
                asset={a}
                compact
                showProjects={showProjects}
                canTrash={mayTrashAsset(a, spacesById ?? EMPTY_SPACES)}
                canToggleAiExclusion={mayToggleAssetAiExclusion(orgRole, a)}
                aiExclusionPending={aiExclusionPendingIds?.has(a.id) ?? false}
                actions={actions}
              />
            </div>
          </div>

          {/* Uniform Card Metadata Footer */}
          <div className="p-3.5 flex flex-col gap-2 bg-card">
            <div className="flex items-center gap-2 min-w-0">
              <AssetKindIcon kind={a.kind} />
              <h3 className="text-sm font-semibold text-foreground group-hover:text-primary transition-colors truncate flex-1">
                {a.title}
              </h3>
              {a.isStarred && (
                <Star className="h-3.5 w-3.5 text-amber-400 fill-amber-400 shrink-0" />
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1">
              {a.space ? (
                <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground max-w-full">
                  <span className="truncate">{a.space.name}</span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded border border-border/80 bg-muted/35 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground/85 max-w-full">
                  <Folder className="h-2.5 w-2.5 shrink-0 opacity-70" />
                  <span className="truncate">{placeLabel(a.owner.id, currentUserId)}</span>
                </span>
              )}
              {a.aiExcluded && <AiExcludedBadge />}
              {showProjects &&
                assetProjects.slice(0, 2).map((proj) => (
                  <Tooltip key={proj.id} content={proj.name} side="top">
                    <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/45 px-1.5 py-0.5 text-[10px] font-mono font-semibold text-foreground shrink-0">
                      <span
                        className="h-1.5 w-1.5 rounded-full shrink-0"
                        style={{ backgroundColor: proj.color }}
                      />
                      <span>{proj.key}</span>
                    </span>
                  </Tooltip>
                ))}
            </div>

            {summary && (
              <p className="text-xs text-muted-foreground tabular-nums truncate">
                {fileSummaryLabel(summary, a.title)}
              </p>
            )}

            <div className="pt-0.5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                {owner ? (
                  <UserAvatar user={owner} size="xs" />
                ) : (
                  <span
                    aria-hidden="true"
                    className="h-5 w-5 rounded-full bg-muted inline-flex items-center justify-center text-[9px] font-semibold text-muted-foreground shrink-0"
                  >
                    {a.owner.displayName.slice(0, 1)}
                  </span>
                )}
                <span className="text-xs text-muted-foreground truncate">
                  {a.owner.displayName.split(' ')[0]}
                </span>
              </div>
              <ModifiedLabel
                updatedAt={a.updatedAt}
                className="text-xs text-muted-foreground tabular-nums shrink-0"
              />
            </div>
          </div>
        </div>
      );
    })}
  </div>
  );
};
