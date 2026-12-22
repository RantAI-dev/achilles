import { useCallback, useEffect, useRef } from 'react';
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
/** The longest delay before a frame naming this very asset triggers its re-read. */
export const ASSET_FRAME_MAX_DELAY_MS = 250;
/** The longest delay before a frame that can reach many people triggers its re-read. */
export const BROAD_FRAME_MAX_DELAY_MS = 2000;

type AccessFrameKind = 'asset' | 'broad';

/**
 * Which kind of re-read one frame asks for, or `null` when it cannot affect this file. A frame
 * naming this asset is `asset`; a Space frame, a frameless hint and every `asset.trashed` are
 * `broad`, because each can reach many people at once.
 */
function accessFrameKind(
  frame: unknown,
  assetId: string,
  assetSpaceId: string | null | undefined
): AccessFrameKind | null {
  const obj = asRecord(frame);
  if (obj?.type !== 'event') return null;
  const event = asRecord(obj.event);
  if (!event || (event.type !== 'permission.revoked' && event.type !== 'asset.trashed')) {
    return null;
  }
  const data = asRecord(event.data);
  const frameAssetId = data && typeof data.assetId === 'string' ? data.assetId : null;
  if (frameAssetId !== null && frameAssetId !== assetId) return null;
  const frameSpaceId = data && typeof data.spaceId === 'string' ? data.spaceId : null;
  if (frameSpaceId !== null && assetSpaceId != null && frameSpaceId !== assetSpaceId) return null;
  if (event.type === 'permission.revoked' && frameAssetId === assetId && data?.broad !== true) {
    return 'asset';
  }
  return 'broad';
}

export function frameAsksAssetRecheck(
  frame: unknown,
  assetId: string,
  assetSpaceId?: string | null
): boolean {
  return accessFrameKind(frame, assetId, assetSpaceId) !== null;
}

/**
 * How long to wait before re-reading for one frame, spread uniformly over its kind's window:
 * 0–250 ms for a frame naming this asset (one person lost a grant), 0–2 s for a broad frame
 * (500 people re-reading inside a quarter second would stampede the server). `null` when the
 * frame does not ask for a re-read.
 */
export function accessFrameDelayMs(
  frame: unknown,
  assetId: string,
  random: () => number,
  assetSpaceId?: string | null
): number | null {
  const kind = accessFrameKind(frame, assetId, assetSpaceId);
  if (kind === null) return null;
  return random() * (kind === 'asset' ? ASSET_FRAME_MAX_DELAY_MS : BROAD_FRAME_MAX_DELAY_MS);
}

/**
 * Re-reads the open file when the person comes back, the socket comes back, a revocation frame
 * arrives, or a download mint is refused: access lost while away or through a missed frame is
 * only seen on this re-read. The query client's own focus handling covers a tab return
 * (`visibilitychange`); a window `focus` alone does not reach it, so both returns are listened
 * for here, on this one read only. Invalidating just the asset key is enough: a refused re-read
 * closes the view (see `useEditorAsset`), an answered one changes nothing on screen.
 */
export function useAssetRecheck(
  assetId: string | null | undefined,
  assetSpaceId?: string | null
): void {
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
  // A frame's re-read must not accept a read that started before the frame arrived: that read
  // can answer 200 from before the revocation and look fresh. Cancel it and read again. The
  // cancel must come first: invalidating with `cancelRefetch` joins a fetch that is still
  // pending (a file's first read) instead of replacing it, so the stale answer would land as
  // the re-read. Cancelling reverts to the data already on screen, so a person who keeps
  // access another way sees no flicker while the fresh read runs.
  const recheckAfterFrame = useCallback(() => {
    if (!assetId) return;
    const key = workspaceKeys.asset(epoch, assetId);
    void (async () => {
      await queryClient.cancelQueries({ queryKey: key });
      await queryClient.refetchQueries({ queryKey: key, type: 'active' });
    })();
  }, [assetId, epoch, queryClient]);

  useConnectionRestored(recheck);

  // A revocation frame for this file (or its Space) re-reads it after a spread random delay
  // (see `accessFrameDelayMs`), so a burst of frames — a Space with many files changing at
  // once — coalesces into one read of the one open file instead of a read per frame. A frame
  // that lands while a timer runs never pushes the read later; when the two kinds meet, the
  // earlier time wins.
  // The Space of the open file and the frame re-read, read through refs so neither restarting
  // this effect drops a timer that is already waiting: the Space id becomes known exactly
  // when a first read lands, which is when a frame-timer must survive.
  const assetSpaceIdRef = useRef(assetSpaceId);
  assetSpaceIdRef.current = assetSpaceId;
  const assetIdRef = useRef(assetId);
  assetIdRef.current = assetId;
  const recheckAfterFrameRef = useRef(recheckAfterFrame);
  recheckAfterFrameRef.current = recheckAfterFrame;
  const pendingFrameRef = useRef<{
    timer: ReturnType<typeof setTimeout>;
    firesAt: number;
    assetId: string;
  } | null>(null);

  useEffect(() => {
    if (!ws || !assetId) return;
    const offFrame = ws.onFrame((frame) => {
      const delay = accessFrameDelayMs(frame, assetId, Math.random, assetSpaceIdRef.current);
      if (delay === null) return;
      const at = Date.now() + delay;
      const pending = pendingFrameRef.current;
      if (pending?.assetId === assetId && at >= pending.firesAt) return;
      if (pending) clearTimeout(pending.timer);
      const timer = setTimeout(() => {
        if (pendingFrameRef.current?.timer === timer) pendingFrameRef.current = null;
        if (assetIdRef.current === assetId) recheckAfterFrameRef.current();
      }, delay);
      pendingFrameRef.current = { timer, firesAt: at, assetId };
    });
    // The waiting timer is not cleared here: it lives in the ref, so the Space id becoming
    // known cannot lose the frame's re-read. The callback checks the asset id (a timer for a
    // file since closed does nothing), and the unmount effect clears what is left.
    return offFrame;
  }, [ws, assetId]);

  useEffect(
    () => () => {
      if (pendingFrameRef.current) clearTimeout(pendingFrameRef.current.timer);
      pendingFrameRef.current = null;
    },
    []
  );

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
