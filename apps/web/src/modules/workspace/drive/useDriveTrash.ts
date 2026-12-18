import { toast } from 'sonner';
import type { AssetResponse, SpaceResponse } from '../../../api/clients/workspace';
import { formatMutationError } from '../../../api/errors';
import { useRestoreAsset, useTrashAsset } from '../../../api/queries/useWorkspaceTrash';
import { useAchilles } from '../../../store/AchillesContext';
import { mayTrashAsset } from './driveTypes';

/**
 * Move to Trash for the Drive menus and the open-asset header. A refusal shows the server's own
 * message. The Undo toast restores; a file that was open closes back to Drive, and the toast
 * says so, because its editor would otherwise keep editing a trashed asset.
 */
export function useDriveTrash(spacesById: ReadonlyMap<string, SpaceResponse>) {
  const { activeAssetId, setActiveAssetId, showToast } = useAchilles();
  const trashAsset = useTrashAsset();
  const restoreAsset = useRestoreAsset();

  const canTrash = (asset: AssetResponse) => mayTrashAsset(asset, spacesById);

  const trash = (asset: { id: string; title: string }) => {
    const wasOpen = activeAssetId === asset.id;
    void (async () => {
      try {
        await trashAsset.mutateAsync(asset.id);
      } catch (err) {
        showToast('Could not move to Trash', formatMutationError(err), 'info');
        return;
      }
      if (wasOpen) setActiveAssetId(null);
      toast.success(`Moved “${asset.title}” to Trash.`, {
        description: wasOpen ? 'The file was open, so it closed.' : undefined,
        duration: 10000,
        action: {
          label: 'Undo',
          onClick: () => {
            void restoreAsset
              .mutateAsync(asset.id)
              .catch((err) => showToast('Could not restore file', formatMutationError(err), 'info'));
          },
        },
      });
    })();
  };

  return { trash, canTrash };
}
