import { useCallback, useEffect } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { useRuntime, useSessionEpoch } from '../../../api/RuntimeProvider';
import { useWorkspaceQueryClient, workspaceKeys } from '../../../api/queries/workspaceKeys';
import { asRecord } from '../../../lib/frameRecord';
import { useConnectionRestored } from '../connectionRestored';

/**
 * Re-reads one file by invalidating its asset read, so the read itself decides whether the
 * file stays open: a refused re-read closes the view, an answered one changes nothing. The
 * triggers are a return or a reconnect (below), a revocation frame, and a refused download
 * mint, which may mean the access behind the open file was lost while nobody was looking.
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
 * Whether one gateway frame asks for a re-read of the open file. `permission.revoked` and
 * `asset.trashed` are hints only: they name an asset or a Space (or nothing), never a title,
 * and the re-read itself decides whether the file stays open. A frame naming another asset
 * cannot affect this one, so it is ignored.
 */
export function frameAsksAssetRecheck(frame: unknown, assetId: string): boolean {
  const obj = asRecord(frame);
  if (obj?.type !== 'event') return false;
  const event = asRecord(obj.event);
  if (!event || (event.type !== 'permission.revoked' && event.type !== 'asset.trashed')) {
    return false;
  }
  const data = asRecord(event.data);
  if (!data) return true;
  const frameAssetId = typeof data.assetId === 'string' ? data.assetId : null;
  return frameAssetId === null || frameAssetId === assetId;
}

/**
 * Re-reads the open file when the person comes back, the socket comes back, a revocation frame
 * arrives, or a download mint is refused: access lost while away or through a missed frame is
 * only seen on this re-read. The query client's own focus handling covers a tab return
 * (`visibilitychange`); a window `focus` alone does not reach it, so both returns are listened
 * for here, on this one read only. Invalidating just the asset key is enough: a refused re-read
 * closes the view (see `useEditorAsset`), an answered one changes nothing on screen.
 */
export function useAssetRecheck(assetId: string | null | undefined): void {
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  const ws = useRuntime().ws;
  const recheck = useCallback(() => {
    if (assetId) {
      // One return fires `visibilitychange`, `focus` and the client's own focus refetch, and
      // each invalidate would otherwise cancel and restart the read the others just started.
      void invalidateAssetRead(queryClient, epoch, assetId, { cancelRefetch: false });
    }
  }, [assetId, epoch, queryClient]);

  useConnectionRestored(recheck);

  // A revocation frame for this file (or its Space) re-reads it at once, after a short random
  // delay, so a burst of frames — a Space with many files changing at once — coalesces into one
  // read of the one open file instead of a read per frame.
  useEffect(() => {
    if (!ws || !assetId) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const offFrame = ws.onFrame((frame) => {
      if (!frameAsksAssetRecheck(frame, assetId)) return;
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        recheck();
      }, Math.random() * 250);
    });
    return () => {
      offFrame();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [ws, assetId, recheck]);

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
