import React from 'react';
import { LinkToProjectDialog } from '../../../components/overlays/LinkToProjectDialog';
import { MoveToSpaceDialog } from '../../../components/overlays/MoveToSpaceDialog';
import { SpaceSettingsDialog } from '../../../components/overlays/SpaceSettingsDialog';
import type { WorkspaceAsset, WorkspaceSpace } from '../../../types/achilles';

interface MoveAndLinkDialogsProps {
  movingAsset: WorkspaceAsset | null;
  linkingAsset: WorkspaceAsset | null;
  onMoveClose: () => void;
  onLinkClose: () => void;
}

/** The two asset dialogs, shared by the Drive browser and the open-asset view. */
export const MoveAndLinkDialogs: React.FC<MoveAndLinkDialogsProps> = ({
  movingAsset,
  linkingAsset,
  onMoveClose,
  onLinkClose,
}) => (
  <>
    <MoveToSpaceDialog
      asset={movingAsset}
      open={Boolean(movingAsset)}
      onOpenChange={(open) => {
        if (!open) onMoveClose();
      }}
    />

    <LinkToProjectDialog
      asset={linkingAsset}
      open={Boolean(linkingAsset)}
      onOpenChange={(open) => {
        if (!open) onLinkClose();
      }}
    />
  </>
);

interface DriveDialogsProps extends MoveAndLinkDialogsProps {
  activeSpace: WorkspaceSpace | null;
  spaceSettingsOpen: boolean;
  onSpaceSettingsOpenChange: (open: boolean) => void;
}

/** Dialogs the Drive browser owns: space settings, move to space, and link to project. */
export const DriveDialogs: React.FC<DriveDialogsProps> = ({
  activeSpace,
  spaceSettingsOpen,
  onSpaceSettingsOpenChange,
  ...assetDialogs
}) => (
  <>
    <SpaceSettingsDialog
      space={activeSpace}
      open={spaceSettingsOpen && Boolean(activeSpace)}
      onOpenChange={onSpaceSettingsOpenChange}
    />

    <MoveAndLinkDialogs {...assetDialogs} />
  </>
);
