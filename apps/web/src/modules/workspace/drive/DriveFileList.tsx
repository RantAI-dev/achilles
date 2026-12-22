import React from 'react';
import { ArrowDown, ArrowUp, Folder, Share2, Star } from 'lucide-react';
import { Tooltip } from '../../../components/ui/tooltip';
import { UserAvatar } from '../../../components/ui/UserAvatar';
import type { AssetResponse, SpaceResponse } from '../../../api/clients/workspace';
import type { OrgRole, TaskProject, UserProfile } from '../../../types/achilles';
import { AiExcludedBadge } from './AiExcludedBadge';
import { AssetMoreMenu } from './AssetMoreMenu';
import { AssetKindIcon, ModifiedLabel, placeLabel } from './driveCells';
import {
  EMPTY_SPACES,
  mayToggleAssetAiExclusion,
  mayTrashAsset,
  type DriveAssetActions,
  type DriveSortDir,
  type DriveSortKey,
} from './driveTypes';

interface DriveFileListProps {
  assets: AssetResponse[];
  actions: DriveAssetActions;
  /** Whether project UI may render (the tasks door). */
  showProjects: boolean;
  projectMap: Map<string, TaskProject>;
  projectIdsFor: (assetId: string) => string[];
  /** The directory, by user id, for owner avatars. */
  usersById: Map<string, UserProfile>;
  currentUserId: string;
  /** The caller's Spaces by id, for who may trash a row; empty until they load. */
  spacesById?: ReadonlyMap<string, SpaceResponse>;
  /** The caller's org role, for who may toggle AI exclusion; a member until the caller names one. */
  orgRole?: OrgRole;
  /** Assets whose AI-exclusion PATCH is in flight, so their menu item disables. */
  aiExclusionPendingIds?: ReadonlySet<string>;
  /** Whether the Name, Owner and Modified headers sort. Recent never sorts. */
  sortable: boolean;
  sortKey: DriveSortKey;
  sortDir: DriveSortDir;
  onSort: (key: DriveSortKey) => void;
}

/** One sortable column header: a button that sorts by it and flips direction when pressed again. */
const SortHeader: React.FC<{
  label: string;
  sortKey: DriveSortKey;
  activeKey: DriveSortKey;
  dir: DriveSortDir;
  onSort: (key: DriveSortKey) => void;
  className?: string;
}> = ({ label, sortKey, activeKey, dir, onSort, className }) => {
  const active = activeKey === sortKey;
  return (
    <th
      aria-sort={active ? (dir === 'asc' ? 'ascending' : 'descending') : undefined}
      className={className}
    >
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        className="inline-flex items-center gap-1 font-medium hover:text-foreground transition-colors cursor-pointer"
      >
        <span>{label}</span>
        {active &&
          (dir === 'asc' ? (
            <ArrowUp className="h-3 w-3" aria-hidden="true" />
          ) : (
            <ArrowDown className="h-3 w-3" aria-hidden="true" />
          ))}
      </button>
    </th>
  );
};

/** The list layout of the Drive browser: one table row per file, straight from the server. */
export const DriveFileList: React.FC<DriveFileListProps> = ({
  assets,
  actions,
  showProjects,
  projectMap,
  projectIdsFor,
  usersById,
  currentUserId,
  spacesById,
  orgRole = 'member',
  aiExclusionPendingIds,
  sortable,
  sortKey,
  sortDir,
  onSort,
}) => (
  <div className="w-full rounded-lg border border-border bg-card overflow-hidden">
    <table className="w-full text-left border-collapse">
      <thead>
        <tr className="bg-muted/40 border-b border-border text-xs font-medium text-muted-foreground">
          {sortable ? (
            <SortHeader
              label="Name"
              sortKey="title"
              activeKey={sortKey}
              dir={sortDir}
              onSort={onSort}
              className="py-2.5 pl-4 pr-4 font-medium"
            />
          ) : (
            <th className="py-2.5 pl-4 pr-4 font-medium">Name</th>
          )}
          {showProjects && (
            <th className="py-2.5 px-4 font-medium w-44 hidden lg:table-cell">Project</th>
          )}
          {sortable ? (
            <SortHeader
              label="Owner"
              sortKey="owner"
              activeKey={sortKey}
              dir={sortDir}
              onSort={onSort}
              className="py-2.5 px-4 font-medium w-48 hidden sm:table-cell"
            />
          ) : (
            <th className="py-2.5 px-4 font-medium w-48 hidden sm:table-cell">Owner</th>
          )}
          {sortable ? (
            <SortHeader
              label="Modified"
              sortKey="updatedAt"
              activeKey={sortKey}
              dir={sortDir}
              onSort={onSort}
              className="py-2.5 px-4 font-medium w-36 hidden md:table-cell"
            />
          ) : (
            <th className="py-2.5 px-4 font-medium w-36 hidden md:table-cell">Modified</th>
          )}
          <th className="py-2.5 pl-4 pr-4 font-medium w-28 text-right">
            <span className="sr-only">Actions</span>
          </th>
        </tr>
      </thead>
      <tbody className="divide-y divide-border/70">
        {assets.map((a) => {
          const owner = usersById.get(a.owner.id);
          const assetProjects = showProjects
            ? projectIdsFor(a.id)
                .map((pid) => projectMap.get(pid))
                .filter((p): p is TaskProject => Boolean(p))
            : [];
          return (
            <tr
              key={a.id}
              onClick={() => actions.open(a.id)}
              className="group hover:bg-muted/35 transition-colors duration-150 cursor-pointer"
            >
              {/* On a phone the name takes what the actions leave and truncates, so they stay on screen. */}
              <td className="py-3 pl-4 pr-4 w-full max-w-0 sm:w-auto sm:max-w-none">
                <div className="flex items-center gap-3 min-w-0">
                  <AssetKindIcon kind={a.kind} />
                  <span className="text-sm font-medium text-foreground truncate group-hover:text-primary transition-colors">
                    {a.title}
                  </span>
                  {a.isStarred && (
                    <Star className="h-3.5 w-3.5 text-amber-400 fill-amber-400 shrink-0" />
                  )}
                  {a.space ? (
                    <span className="hidden sm:inline-flex items-center gap-1 rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground shrink-0 max-w-[160px]">
                      <span className="truncate">{a.space.name}</span>
                    </span>
                  ) : (
                    <span className="hidden sm:inline-flex items-center gap-1 rounded border border-border/80 bg-muted/35 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground/85 shrink-0 max-w-[160px]">
                      <Folder className="h-3 w-3 shrink-0 opacity-70" />
                      <span className="truncate">{placeLabel(a.owner.id, currentUserId)}</span>
                    </span>
                  )}
                  {a.aiExcluded && <AiExcludedBadge />}
                </div>
              </td>
              {showProjects && (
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
              )}
              <td className="py-3 px-4 hidden sm:table-cell">
                <div className="flex items-center gap-2 min-w-0">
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
                  <span className="text-sm text-muted-foreground truncate">
                    {a.owner.displayName}
                  </span>
                </div>
              </td>
              <td className="py-3 px-4 text-xs text-muted-foreground tabular-nums hidden md:table-cell">
                <ModifiedLabel updatedAt={a.updatedAt} />
              </td>
              <td
                className="py-3 pl-4 pr-4 text-right"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="inline-flex items-center justify-end gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity duration-150">
                  <Tooltip content={a.isStarred ? 'Unstar' : 'Star'}>
                    <button
                      type="button"
                      onClick={() => actions.toggleStar(a)}
                      aria-label={a.isStarred ? 'Unstar file' : 'Star file'}
                      className="h-8 w-8 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]"
                    >
                      <Star
                        className={`h-4 w-4 ${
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
                        className="h-8 w-8 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]"
                      >
                        <Share2 className="h-4 w-4" />
                      </button>
                    </Tooltip>
                  )}
                  <AssetMoreMenu
                    asset={a}
                    showProjects={showProjects}
                    canTrash={mayTrashAsset(a, spacesById ?? EMPTY_SPACES)}
                    canToggleAiExclusion={mayToggleAssetAiExclusion(orgRole, a)}
                    aiExclusionPending={aiExclusionPendingIds?.has(a.id) ?? false}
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
