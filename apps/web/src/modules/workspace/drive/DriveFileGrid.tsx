import React from 'react';
import { Folder, Share2, Star } from 'lucide-react';
import { AssetIcon } from '../../../components/ui/AssetBadge';
import { SpaceIcon } from '../../../components/ui/SpaceIcon';
import { Tooltip } from '../../../components/ui/tooltip';
import { UserAvatar } from '../../../components/ui/UserAvatar';
import { canShareAsset } from '../../../lib/permissions';
import type {
  BaseRecord,
  Team,
  TaskProject,
  UserProfile,
  WorkspaceAsset,
  WorkspaceSpace,
} from '../../../types/achilles';
import { AssetThumbnailPreview } from '../components/AssetThumbnailPreview';
import { AssetMoreMenu } from './AssetMoreMenu';
import type { DriveAssetActions } from './driveTypes';

interface DriveFileGridProps {
  assets: WorkspaceAsset[];
  baseRecords: BaseRecord[];
  currentUser: UserProfile;
  spaces: WorkspaceSpace[];
  teams: Team[];
  projectMap: Map<string, TaskProject>;
  getUserById: (id: string) => UserProfile;
  actions: DriveAssetActions;
}

/** The grid layout of the Drive browser: one card per file. */
export const DriveFileGrid: React.FC<DriveFileGridProps> = ({
  assets,
  baseRecords,
  currentUser,
  spaces,
  teams,
  projectMap,
  getUserById,
  actions,
}) => (
  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
    {assets.map((a) => {
      const owner = getUserById(a.ownerId);
      const assetSpace = a.spaceId
        ? spaces.find((s) => s.id === a.spaceId)
        : undefined;
      const assetProjects = (a.projectIds ?? [])
        .map((pid) => projectMap.get(pid))
        .filter((p): p is TaskProject => Boolean(p));
      const fallbackLocation =
        a.driveSection === 'my-drive'
          ? 'My Drive'
          : a.driveSection === 'shared-with-me'
            ? 'Shared with Me'
            : a.folder || 'Shared Drives';
      return (
        <div
          key={a.id}
          onClick={() => actions.open(a.id)}
          className="group rounded-lg border border-border bg-card hover:border-primary/45 hover:shadow-xs overflow-hidden flex flex-col transition-[border-color,box-shadow] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer"
        >
          {/* Thumbnail Preview Stage */}
          <div className="relative h-36 bg-muted/40 border-b border-border/70 px-3 pt-3 overflow-hidden">
            <AssetThumbnailPreview asset={a} baseRecords={baseRecords} />

            {/* Floating Hover Actions */}
            <div
              onClick={(e) => e.stopPropagation()}
              className="absolute top-2 right-2 flex items-center gap-0.5 rounded-lg border border-border/80 bg-background/95 backdrop-blur-sm p-0.5 shadow-xs opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity duration-150"
            >
              <Tooltip content={a.starred ? 'Unstar' : 'Star'}>
                <button
                  type="button"
                  onClick={() => actions.toggleStar(a.id)}
                  aria-label={a.starred ? 'Unstar file' : 'Star file'}
                  className="h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]"
                >
                  <Star
                    className={`h-3.5 w-3.5 ${
                      a.starred ? 'text-amber-400 fill-amber-400' : ''
                    }`}
                  />
                </button>
              </Tooltip>
              {canShareAsset(currentUser, a, spaces, teams) && (
                <Tooltip content="Share">
                  <button
                    type="button"
                    onClick={() => actions.share(a.id)}
                    aria-label="Share file"
                    className="h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]"
                  >
                    <Share2 className="h-3.5 w-3.5" />
                  </button>
                </Tooltip>
              )}
              <AssetMoreMenu
                asset={a}
                compact
                currentUser={currentUser}
                spaces={spaces}
                teams={teams}
                actions={actions}
              />
            </div>
          </div>

          {/* Uniform Card Metadata Footer */}
          <div className="p-3.5 flex flex-col gap-2 bg-card">
            <div className="flex items-center gap-2 min-w-0">
              <AssetIcon type={a.type} size="sm" />
              <h3 className="text-sm font-semibold text-foreground group-hover:text-primary transition-colors truncate flex-1">
                {a.title}
              </h3>
              {a.starred && (
                <Star className="h-3.5 w-3.5 text-amber-400 fill-amber-400 shrink-0" />
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1">
              {assetSpace ? (
                <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground max-w-full">
                  <SpaceIcon icon={assetSpace.icon} className="h-2.5 w-2.5 shrink-0 opacity-75" />
                  <span className="truncate">{assetSpace.name}</span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded border border-border/80 bg-muted/35 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground/85 max-w-full">
                  <Folder className="h-2.5 w-2.5 shrink-0 opacity-70" />
                  <span className="truncate">{fallbackLocation}</span>
                </span>
              )}
              {assetProjects.slice(0, 2).map((proj) => (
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

            <div className="pt-0.5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                <UserAvatar user={owner} size="xs" />
                <span className="text-xs text-muted-foreground truncate">
                  {owner.name.split(' ')[0]}
                </span>
              </div>
              <span className="text-xs text-muted-foreground tabular-nums shrink-0">
                {a.updatedAt}
              </span>
            </div>
          </div>
        </div>
      );
    })}
  </div>
);
