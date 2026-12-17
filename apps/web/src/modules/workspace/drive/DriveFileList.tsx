import React from 'react';
import { Folder, Share2, Star } from 'lucide-react';
import { AssetIcon } from '../../../components/ui/AssetBadge';
import { SpaceIcon } from '../../../components/ui/SpaceIcon';
import { Tooltip } from '../../../components/ui/tooltip';
import { UserAvatar } from '../../../components/ui/UserAvatar';
import { canShareAsset } from '../../../lib/permissions';
import type {
  Team,
  TaskProject,
  UserProfile,
  WorkspaceAsset,
  WorkspaceSpace,
} from '../../../types/achilles';
import { AssetMoreMenu } from './AssetMoreMenu';
import type { DriveAssetActions } from './driveTypes';

interface DriveFileListProps {
  assets: WorkspaceAsset[];
  currentUser: UserProfile;
  spaces: WorkspaceSpace[];
  teams: Team[];
  projectMap: Map<string, TaskProject>;
  getUserById: (id: string) => UserProfile;
  actions: DriveAssetActions;
}

/** The list layout of the Drive browser: one table row per file. */
export const DriveFileList: React.FC<DriveFileListProps> = ({
  assets,
  currentUser,
  spaces,
  teams,
  projectMap,
  getUserById,
  actions,
}) => (
  <div className="w-full rounded-lg border border-border bg-card overflow-hidden">
    <table className="w-full text-left border-collapse">
      <thead>
        <tr className="bg-muted/40 border-b border-border text-xs font-medium text-muted-foreground">
          <th className="py-2.5 pl-4 pr-4 font-medium">Name</th>
          <th className="py-2.5 px-4 font-medium w-44 hidden lg:table-cell">Project</th>
          <th className="py-2.5 px-4 font-medium w-48 hidden sm:table-cell">Owner</th>
          <th className="py-2.5 px-4 font-medium w-36 hidden md:table-cell">Modified</th>
          <th className="py-2.5 pl-4 pr-4 font-medium w-28 text-right">
            <span className="sr-only">Actions</span>
          </th>
        </tr>
      </thead>
      <tbody className="divide-y divide-border/70">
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
            <tr
              key={a.id}
              onClick={() => actions.open(a.id)}
              className="group hover:bg-muted/35 transition-colors duration-150 cursor-pointer"
            >
              <td className="py-3 pl-4 pr-4">
                <div className="flex items-center gap-3 min-w-0">
                  <AssetIcon type={a.type} size="sm" />
                  <span className="text-sm font-medium text-foreground truncate group-hover:text-primary transition-colors">
                    {a.title}
                  </span>
                  {a.starred && (
                    <Star className="h-3.5 w-3.5 text-amber-400 fill-amber-400 shrink-0" />
                  )}
                  {assetSpace ? (
                    <span className="hidden sm:inline-flex items-center gap-1 rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground shrink-0 max-w-[160px]">
                      <SpaceIcon icon={assetSpace.icon} className="h-3 w-3 shrink-0 opacity-75" />
                      <span className="truncate">{assetSpace.name}</span>
                    </span>
                  ) : (
                    <span className="hidden sm:inline-flex items-center gap-1 rounded border border-border/80 bg-muted/35 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground/85 shrink-0 max-w-[160px]">
                      <Folder className="h-3 w-3 shrink-0 opacity-70" />
                      <span className="truncate">{fallbackLocation}</span>
                    </span>
                  )}
                </div>
              </td>
              <td className="py-3 px-4 hidden lg:table-cell">
                {assetProjects.length > 0 ? (
                  <div className="flex items-center gap-1 flex-wrap">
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
                    {assetProjects.length > 2 && (
                      <span className="text-[11px] font-mono text-muted-foreground tabular-nums">
                        +{assetProjects.length - 2}
                      </span>
                    )}
                  </div>
                ) : (
                  <span className="text-xs text-muted-foreground/50">—</span>
                )}
              </td>
              <td className="py-3 px-4 hidden sm:table-cell">
                <div className="flex items-center gap-2 min-w-0">
                  <UserAvatar user={owner} size="xs" />
                  <span className="text-sm text-muted-foreground truncate">
                    {owner.name}
                  </span>
                </div>
              </td>
              <td className="py-3 px-4 text-xs text-muted-foreground tabular-nums hidden md:table-cell">
                {a.updatedAt}
              </td>
              <td
                className="py-3 pl-4 pr-4 text-right"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="inline-flex items-center justify-end gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity duration-150">
                  <Tooltip content={a.starred ? 'Unstar' : 'Star'}>
                    <button
                      type="button"
                      onClick={() => actions.toggleStar(a.id)}
                      aria-label={a.starred ? 'Unstar file' : 'Star file'}
                      className="h-8 w-8 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]"
                    >
                      <Star
                        className={`h-4 w-4 ${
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
                        className="h-8 w-8 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]"
                      >
                        <Share2 className="h-4 w-4" />
                      </button>
                    </Tooltip>
                  )}
                  <AssetMoreMenu
                    asset={a}
                    currentUser={currentUser}
                    spaces={spaces}
                    teams={teams}
                    actions={actions}
                  />
                </div>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  </div>
);
