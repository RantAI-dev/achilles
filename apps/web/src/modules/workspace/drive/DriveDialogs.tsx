import React, { useMemo } from 'react';
import { LinkToProjectDialog } from '../../../components/overlays/LinkToProjectDialog';
import { MoveToSpaceDialog } from '../../../components/overlays/MoveToSpaceDialog';
import type { WorkspaceAsset, WorkspaceAssetType } from '../../../types/achilles';
import { ASSET_META } from '../../../components/ui/AssetBadge';
import type { AssetActionTarget, LinkAssetTarget } from './driveTypes';
import { RenameAssetDialog } from './RenameAssetDialog';
import { useAssetProjectLinks } from './projectLinks';

/** The editor shape the project dialog takes, from the least of a file its row carries. */
function toLinkableAsset(target: LinkAssetTarget, projectIds: string[]): WorkspaceAsset {
  const type: WorkspaceAssetType =
    target.kind in ASSET_META ? (target.kind as WorkspaceAssetType) : 'doc';
  return {
    id: target.id,
    title: target.title,
    type,
    folder: '',
    driveSection: 'my-drive',
    spaceId: target.spaceId ?? undefined,
    ownerId: target.ownerId,
    updatedAt: '',
    starred: false,
    linkAccess: 'private',
    disableDownload: false,
    guests: [],
    description: '',
    projectIds,
  };
}

interface MoveAndLinkDialogsProps {
  movingAsset: AssetActionTarget | null;
  linkingAsset: LinkAssetTarget | null;
  onMoveClose: () => void;
  onLinkClose: () => void;
}

/** The move and link dialogs, shared by the Drive browser and the open-asset view. */
export const MoveAndLinkDialogs: React.FC<MoveAndLinkDialogsProps> = ({
  movingAsset,
  linkingAsset,
  onMoveClose,
  onLinkClose,
}) => {
  const projectIdsFor = useAssetProjectLinks();
  const linkable = useMemo(
    () =>
      linkingAsset
        ? toLinkableAsset(linkingAsset, projectIdsFor(linkingAsset.id))
        : null,
    [linkingAsset, projectIdsFor]
  );

  return (
    <>
      <MoveToSpaceDialog
        asset={movingAsset}
        open={Boolean(movingAsset)}
        onOpenChange={(open) => {
          if (!open) onMoveClose();
        }}
      />

      <LinkToProjectDialog
        asset={linkable}
        open={Boolean(linkable)}
        onOpenChange={(open) => {
          if (!open) onLinkClose();
        }}
      />
    </>
  );
};

interface DriveDialogsProps extends MoveAndLinkDialogsProps {
  renamingAsset: { id: string; title: string } | null;
  onRenameClose: () => void;
}

/** Dialogs the Drive browser owns: move to space, link to project, and rename. */
export const DriveDialogs: React.FC<DriveDialogsProps> = ({
  renamingAsset,
  onRenameClose,
  ...assetDialogs
}) => (
  <>
    <RenameAssetDialog
      asset={renamingAsset}
      open={Boolean(renamingAsset)}
      onOpenChange={(open) => {
        if (!open) onRenameClose();
      }}
    />

    <MoveAndLinkDialogs {...assetDialogs} />
  </>
);
