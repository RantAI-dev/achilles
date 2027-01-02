import React, { useRef } from 'react';
import { Menu } from '@base-ui/react/menu';
import {
  BotOff,
  Copy,
  Download,
  ExternalLink,
  FolderInput,
  FileDown,
  FolderKanban,
  History,
  MoreHorizontal,
  Pencil,
  Share2,
  Star,
  Trash2,
  Upload,
} from 'lucide-react';
import { Tooltip } from '../../../components/ui/tooltip';
import { isClosedKind } from '../../../lib/closedKinds';
import type { AssetResponse } from '../../../api/clients/workspace';
import { useDocWordExport } from '../exports/useDocWordExport';
import type { DriveAssetActions } from './driveTypes';
import { useFileVersionEntry } from './fileVersionEntry';

interface AssetMoreMenuProps {
  asset: AssetResponse;
  compact?: boolean;
  /** Whether project UI may render (the tasks door); Link to Project follows it. */
  showProjects: boolean;
  /** Whether the server would let this caller trash the asset; Move to Trash follows it. */
  canTrash?: boolean;
  /** Whether this caller may set the asset's AI exclusion (org owner or admin, live asset). */
  canToggleAiExclusion?: boolean;
  /** Whether an AI-exclusion PATCH for this asset is already in flight. */
  aiExclusionPending?: boolean;
  actions: DriveAssetActions;
}

const itemClass =
  'flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent data-[disabled]:opacity-50 data-[disabled]:cursor-not-allowed';

/**
 * The "More actions" menu on a list row or a grid card. What it offers is what the server's
 * `access` allows for this viewer, Share included.
 */
export const AssetMoreMenu: React.FC<AssetMoreMenuProps> = ({
  asset: a,
  compact = false,
  showProjects,
  canTrash = false,
  canToggleAiExclusion = false,
  aiExclusionPending = false,
  actions,
}) => {
  const versions = useFileVersionEntry();
  const wordExport = useDocWordExport();
  const trigger = useRef<HTMLButtonElement>(null);
  const target = {
    id: a.id,
    title: a.title,
    kind: a.kind,
    spaceId: a.space?.id ?? null,
    ownerId: a.owner.id,
  };
  return (
    <Menu.Root>
      <Tooltip content="More actions">
        <Menu.Trigger
          ref={trigger}
          aria-label="More actions"
          className={`${compact ? 'h-7 w-7' : 'h-8 w-8'} inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]`}
        >
          <MoreHorizontal className={compact ? 'h-3.5 w-3.5' : 'h-4 w-4'} />
        </Menu.Trigger>
      </Tooltip>
      <Menu.Portal>
        <Menu.Positioner sideOffset={4} align="end" className="z-50">
          <Menu.Popup className="w-60 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
            <Menu.Item onClick={() => actions.open(a.id)} className={itemClass}>
              <ExternalLink className="h-4 w-4 text-muted-foreground" />
              <span>Open</span>
            </Menu.Item>
            {a.kind === 'file' && (
              <Menu.Item onClick={() => actions.download({ id: a.id })} className={itemClass}>
                <Download className="h-4 w-4 text-muted-foreground" />
                <span>Download</span>
              </Menu.Item>
            )}
            {a.kind === 'doc' && !isClosedKind(a.kind) && wordExport.offered && (
              <Menu.Item
                onClick={() => wordExport.start(a)}
                disabled={wordExport.offered === 'needsServer'}
                className={itemClass}
              >
                <FileDown className="h-4 w-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0">
                  <span className="block">Download as Word (.docx)</span>
                  {wordExport.offered === 'needsServer' && (
                    <span className="block text-xs font-normal text-muted-foreground">Needs a server</span>
                  )}
                </span>
              </Menu.Item>
            )}
            {versions?.offered(a) && (
              <Menu.Item onClick={() => versions.openHistory(a, trigger.current!)} className={itemClass}>
                <History className="h-4 w-4 text-muted-foreground" />
                <span>Version history</span>
              </Menu.Item>
            )}
            {versions?.offersUpload(a) && (
              <Menu.Item onClick={() => versions.uploadVersion(a, trigger.current!)} className={itemClass}>
                <Upload className="h-4 w-4 text-muted-foreground" />
                <span>Upload new version</span>
              </Menu.Item>
            )}
            {a.access.canRename && (
              <Menu.Item onClick={() => actions.rename(a)} className={itemClass}>
                <Pencil className="h-4 w-4 text-muted-foreground" />
                <span>Rename</span>
              </Menu.Item>
            )}
            {a.access.canDuplicate && !isClosedKind(a.kind) && (
              <Menu.Item onClick={() => actions.duplicate(a)} className={itemClass}>
                <Copy className="h-4 w-4 text-muted-foreground" />
                <span>Duplicate</span>
              </Menu.Item>
            )}
            {a.access.canMove && (
              <Menu.Item onClick={() => actions.moveToSpace(target)} className={itemClass}>
                <FolderInput className="h-4 w-4 text-muted-foreground" />
                <span>Move to Space...</span>
              </Menu.Item>
            )}
            {showProjects && a.access.canMove && (
              <Menu.Item onClick={() => actions.linkToProject(target)} className={itemClass}>
                <FolderKanban className="h-4 w-4 text-muted-foreground" />
                <span>Link to Project...</span>
              </Menu.Item>
            )}
            {a.access.canShare && (
              <Menu.Item onClick={() => actions.share(a.id)} className={itemClass}>
                <Share2 className="h-4 w-4 text-muted-foreground" />
                <span>Share</span>
              </Menu.Item>
            )}
            <Menu.Item onClick={() => actions.toggleStar(a)} className={itemClass}>
              <Star className="h-4 w-4 text-muted-foreground" />
              <span>{a.isStarred ? 'Unstar' : 'Star'}</span>
            </Menu.Item>
            {canToggleAiExclusion && (
              <Menu.Item
                onClick={() => actions.toggleAiExclusion({ id: a.id, aiExcluded: a.aiExcluded })}
                disabled={aiExclusionPending}
                className={itemClass}
              >
                <BotOff className="h-4 w-4 text-muted-foreground" />
                <span>{a.aiExcluded ? 'Include in AI' : 'Exclude from AI'}</span>
              </Menu.Item>
            )}
            {canTrash && (
              <Menu.Item onClick={() => actions.trash(a)} className={itemClass}>
                <Trash2 className="h-4 w-4 text-muted-foreground" />
                <span>Move to Trash</span>
              </Menu.Item>
            )}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
};
