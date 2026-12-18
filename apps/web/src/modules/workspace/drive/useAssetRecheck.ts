import { useCallback, useEffect } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { useSessionEpoch } from '../../../api/RuntimeProvider';
import { useWorkspaceQueryClient, workspaceKeys } from '../../../api/queries/workspaceKeys';
import { useConnectionRestored } from '../connectionRestored';

/**
 * Re-reads one file by invalidating its asset read, so the read itself decides whether the
 * file stays open: a refused re-read closes the view, an answered one changes nothing. The
 * triggers are a return or a reconnect (below) and a refused download mint, which may mean
 * the access behind the open file was lost while nobody was looking.
 */
export function invalidateAssetRead(
  queryClient: QueryClient,
  epoch: number,
  assetId: string,
  options?: { cancelRefetch?: boolean }
): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: workspaceKeys.asset(epoch, assetId) }, options);
}

/**
 * Re-reads the open file when the person comes back or the socket comes back: frames sent
 * meanwhile may have been lost, and a `permission.revoked` frame never reaches the browser,
 * so access lost while away is only seen on this re-read. The query client's own focus
 * handling covers a tab return (`visibilitychange`); a window `focus` alone does not reach
 * it, so both returns are listened for here, on this one read only. Invalidating just the
 * asset key is enough: a refused re-read closes the view (see `useEditorAsset`), an answered
 * one changes nothing on screen.
 */
export function useAssetRecheck(assetId: string | null | undefined): void {
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  const recheck = useCallback(() => {
    if (assetId) {
      // One return fires `visibilitychange`, `focus` and the client's own focus refetch, and
      // each invalidate would otherwise cancel and restart the read the others just started.
      void invalidateAssetRead(queryClient, epoch, assetId, { cancelRefetch: false });
    }
  }, [assetId, epoch, queryClient]);

  useConnectionRestored(recheck);

  useEffect(() => {
    if (!assetId) return;
    const onReturn = () => {
      if (document.visibilityState === 'visible') recheck();
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [assetId, recheck]);
}
