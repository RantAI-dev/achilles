import React from 'react';
import { Menu } from '@base-ui/react/menu';
import { ExternalLink, FolderInput, FolderKanban, MoreHorizontal, Share2, Star } from 'lucide-react';
import { Tooltip } from '../../../components/ui/tooltip';
import { canMoveAsset as canMoveAssetPermission, canShareAsset } from '../../../lib/permissions';
import type { Team, UserProfile, WorkspaceAsset, WorkspaceSpace } from '../../../types/achilles';
import type { DriveAssetActions } from './driveTypes';

interface AssetMoreMenuProps {
  asset: WorkspaceAsset;
  compact?: boolean;
  currentUser: UserProfile;
  spaces: WorkspaceSpace[];
  teams: Team[];
  actions: DriveAssetActions;
}

/** The "More actions" menu on a list row or a grid card. */
export const AssetMoreMenu: React.FC<AssetMoreMenuProps> = ({
  asset: a,
  compact = false,
  currentUser,
  spaces,
  teams,
  actions,
}) => {
  const movable = canMoveAssetPermission(currentUser, a, spaces, teams);
  const shareable = canShareAsset(currentUser, a, spaces, teams);
  return (
    <Menu.Root>
      <Tooltip content="More actions">
        <Menu.Trigger
          aria-label="More actions"
          className={`${compact ? 'h-7 w-7' : 'h-8 w-8'} inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]`}
        >
          <MoreHorizontal className={compact ? 'h-3.5 w-3.5' : 'h-4 w-4'} />
        </Menu.Trigger>
      </Tooltip>
      <Menu.Portal>
        <Menu.Positioner sideOffset={4} align="end" className="z-50">
          <Menu.Popup className="w-48 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
            <Menu.Item
              onClick={() => actions.open(a.id)}
              className="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
            >
              <ExternalLink className="h-4 w-4 text-muted-foreground" />
              <span>Open</span>
            </Menu.Item>
            {movable && (
              <Menu.Item
                onClick={() => actions.linkToProject(a.id)}
                className="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
              >
                <FolderKanban className="h-4 w-4 text-muted-foreground" />
                <span>Link to Project...</span>
              </Menu.Item>
            )}
            {movable && (
              <Menu.Item
                onClick={() => actions.moveToSpace(a.id)}
                className="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
              >
                <FolderInput className="h-4 w-4 text-muted-foreground" />
                <span>Move to Space...</span>
              </Menu.Item>
            )}
            {shareable && (
              <Menu.Item
                onClick={() => actions.share(a.id)}
                className="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
              >
                <Share2 className="h-4 w-4 text-muted-foreground" />
                <span>Share</span>
              </Menu.Item>
            )}
            <Menu.Item
              onClick={() => actions.toggleStar(a.id)}
              className="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
            >
              <Star className="h-4 w-4 text-muted-foreground" />
              <span>{a.starred ? 'Unstar' : 'Star'}</span>
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
};
