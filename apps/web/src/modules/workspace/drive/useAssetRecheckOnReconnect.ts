import { useSessionEpoch } from '../../../api/RuntimeProvider';
import { useWorkspaceQueryClient, workspaceKeys } from '../../../api/queries/workspaceKeys';
import { useConnectionRestored } from '../connectionRestored';

/**
 * Re-reads the open file when the socket comes back: frames sent meanwhile may have been lost,
 * and a `permission.revoked` frame never reaches the browser, so access lost while away is
 * only seen on this re-read. Invalidating the one asset read is enough: a refused re-read
 * closes the view (see `useEditorAsset`), an answered one changes nothing on screen.
 */
export function useAssetRecheckOnReconnect(assetId: string | null | undefined): void {
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  useConnectionRestored(() => {
    if (assetId) {
      void queryClient.invalidateQueries({ queryKey: workspaceKeys.asset(epoch, assetId) });
    }
  });
}
