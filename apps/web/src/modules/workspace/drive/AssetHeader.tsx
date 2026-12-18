import React from 'react';
import { FolderInput, FolderKanban, Lock, Share2, Star, Trash2 } from 'lucide-react';
import { formatRelative } from '../../../lib/notifications/relativeTime';
import { AssetIcon } from '../../../components/ui/AssetBadge';
import { Button } from '../../../components/ui/button';
import { Tooltip } from '../../../components/ui/tooltip';
import type { TaskProject, WorkspaceAsset } from '../../../types/achilles';
import type { DriveAssetActions } from './driveTypes';

interface AssetHeaderProps {
  asset: WorkspaceAsset;
  /** The Space's name, My Drive or Shared with Me. */
  place: string;
  projects: TaskProject[];
  canEdit: boolean;
  canMove: boolean;
  canLinkToProject: boolean;
  canShare: boolean;
  /** Whether the caller may move this file to Trash, as the server judges it. */
  canTrash?: boolean;
  actions: DriveAssetActions;
  /** Stars or unstars the open file; the caller owns the server call. Omitted hides the star. */
  onToggleStar?: () => void;
}

/** The server's ISO time as the Drive shows times ("12m", "3d"); a label that does not parse stays as it is. */
function updatedLabel(updatedAt: string): string {
  return formatRelative(updatedAt, new Date()) || updatedAt;
}

/** The header above an open file: its icon, title, badges, and the file's own actions. */
export const AssetHeader: React.FC<AssetHeaderProps> = ({
  asset,
  place,
  projects,
  canEdit,
  canMove,
  canLinkToProject,
  canShare,
  canTrash = false,
  actions,
  onToggleStar,
}) => (
  <div className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0">
    <div className="flex items-center gap-3 min-w-0">
      <AssetIcon type={asset.type} size="sm" />
      <div className="min-w-0 flex flex-col justify-center">
        <div className="flex items-center gap-2 min-w-0">
          <h1 className="text-[15px] font-semibold leading-tight tracking-tight text-foreground truncate">
            {asset.title}
          </h1>
          {!canEdit && (
            <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/60 px-2 py-0.5 text-xs font-medium text-muted-foreground shrink-0">
              Read-only
            </span>
          )}
          {asset.aiExcluded && (
            <span className="inline-flex items-center gap-1 rounded border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300 shrink-0">
              <Lock className="h-3 w-3" /> Confidential
            </span>
          )}
          {projects.slice(0, 2).map((proj) => (
            <span
              key={proj.id}
              className="hidden md:inline-flex items-center gap-1 rounded border border-border bg-muted/45 px-1.5 py-0.5 text-[10px] font-mono font-semibold text-foreground shrink-0"
            >
              <span
                className="h-1.5 w-1.5 rounded-full shrink-0"
                style={{ backgroundColor: proj.color }}
              />
              {proj.key}
            </span>
          ))}
        </div>
        <p className="text-xs leading-tight text-muted-foreground truncate tabular-nums mt-0.5">
          {place} · Updated {updatedLabel(asset.updatedAt)}
        </p>
      </div>
    </div>

    <div className="flex items-center gap-2 shrink-0">
      {canLinkToProject && (
        <Tooltip content="Link to Project">
          <Button
            variant="outline"
            size="icon"
            onClick={() =>
              actions.linkToProject({
                id: asset.id,
                title: asset.title,
                kind: asset.type,
                spaceId: asset.spaceId ?? null,
                ownerId: asset.ownerId,
              })
            }
            aria-label="Link to Project"
          >
            <FolderKanban className="h-4 w-4 text-muted-foreground" />
          </Button>
        </Tooltip>
      )}
      {canMove && (
        <Tooltip content="Move to Space">
          <Button
            variant="outline"
            size="icon"
            onClick={() =>
              actions.moveToSpace({
                id: asset.id,
                title: asset.title,
                kind: asset.type,
                spaceId: asset.spaceId ?? null,
              })
            }
            aria-label="Move to Space"
          >
            <FolderInput className="h-4 w-4 text-muted-foreground" />
          </Button>
        </Tooltip>
      )}
      {onToggleStar && (
        <Tooltip content={asset.starred ? 'Unstar file' : 'Star file'}>
          <Button
            variant="outline"
            size="icon"
            onClick={onToggleStar}
            aria-label={asset.starred ? 'Unstar file' : 'Star file'}
          >
            <Star
              className={`h-4 w-4 ${
                asset.starred ? 'text-amber-400 fill-amber-400' : 'text-muted-foreground'
              }`}
            />
          </Button>
        </Tooltip>
      )}
      {canTrash && (
        <Tooltip content="Move to Trash">
          <Button
            variant="outline"
            size="icon"
            onClick={() => actions.trash(asset)}
            aria-label="Move to Trash"
          >
            <Trash2 className="h-4 w-4 text-muted-foreground" />
          </Button>
        </Tooltip>
      )}
      {canShare && (
        <Button
          variant="default"
          size="md"
          onClick={() => actions.share(asset.id)}
        >
          <Share2 className="h-4 w-4" />
          Share
        </Button>
      )}
    </div>
  </div>
);
