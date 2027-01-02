import { toast } from 'sonner';
import type { AssetResponse, SpaceResponse } from '../../../api/clients/workspace';
import { formatMutationError } from '../../../api/errors';
import { useRestoreAsset, useTrashAsset } from '../../../api/queries/useWorkspaceTrash';
import { isClosedKind } from '../../../lib/closedKinds';
import { useAchilles } from '../../../store/AchillesContext';
import { leaveShareLinkOpener } from '../shareLinkOpened';
import { mayTrashAsset } from './driveTypes';

/**
 * Move to Trash for the Drive menus and the open-asset header. A refusal shows the server's own
 * message. The Undo toast restores; a file that was open closes back to Drive, and the toast
 * says so, because its editor would otherwise keep editing a trashed asset.
 */
export function useDriveTrash(spacesById: ReadonlyMap<string, SpaceResponse>) {
  const { activeAssetId, setActiveAssetId, setDriveSection, setSelectedSpaceId, showToast } = useAchilles();
  const trashAsset = useTrashAsset();
  const restoreAsset = useRestoreAsset();

  const canTrash = (asset: AssetResponse) => mayTrashAsset(asset, spacesById);

  const trash = (asset: { id: string; title: string; kind?: string; type?: string }) => {
    const wasOpen = activeAssetId === asset.id;
    void (async () => {
      try {
        await trashAsset.mutateAsync(asset.id);
      } catch (err) {
        showToast('Could not move to Trash', formatMutationError(err), 'info');
        return;
      }
      if (wasOpen) setActiveAssetId(null);
      // A closed kind cannot come back, so its toast offers no Undo.
      const closed = isClosedKind(asset.kind ?? asset.type ?? '');
      toast.success(`Moved “${asset.title}” to Trash.`, {
        description: wasOpen ? 'The file was open, so it closed.' : undefined,
        duration: 10000,
        ...(closed
          ? {}
          : {
              action: {
                label: 'Undo',
                onClick: () => {
                  void restoreAsset
                    .mutateAsync(asset.id)
                    .then(() => toast.success(`Restored “${asset.title}”.`))
                    .catch((err) => showToast('Could not restore file', formatMutationError(err), 'info'));
                },
              },
            }),
      });
    })();
  };

  /** Opens the Trash view, as the storage-limit banner's Empty Trash link does. */
  const openTrash = () => {
    leaveShareLinkOpener();
    setDriveSection('trash');
    setSelectedSpaceId(null);
    setActiveAssetId(null);
  };

  return { trash, canTrash, openTrash };
}
