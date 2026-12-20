import { useEffect, useRef } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { useAccess } from '../../api/AccessProvider';
import { useRuntime, useSessionEpoch } from '../../api/RuntimeProvider';
import { useWorkspaceQueryClient, workspaceKeys } from '../../api/queries/workspaceKeys';
import { asRecord } from '../../lib/frameRecord';
import { ASSET_FRAME_MAX_DELAY_MS, BROAD_FRAME_MAX_DELAY_MS } from './drive/useAssetRecheck';

/**
 * How long to wait before re-reading the Space and asset lists for one frame, or `null` when
 * the frame is no access-loss hint for this person. Frames arrive on this person's own
 * socket, so every `permission.revoked` / `asset.trashed` asks for the refresh; the wait is
 * spread like the open file's (`useAssetRecheck`): 0–250 ms for a frame naming one asset
 * (one person lost one grant), 0–2 s for everything that can reach many people — a Space
 * frame, a bare hint, a broad-flagged frame, a trash — so a bulk removal does not make a
 * whole team re-read at once.
 */
export function listRefreshDelayMs(frame: unknown, random: () => number): number | null {
  const obj = asRecord(frame);
  if (obj?.type !== 'event') return null;
  const event = asRecord(obj.event);
  if (!event || (event.type !== 'permission.revoked' && event.type !== 'asset.trashed')) {
    return null;
  }
  const data = asRecord(event.data);
  const assetOnly =
    event.type === 'permission.revoked' &&
    typeof data?.assetId === 'string' &&
    typeof data?.spaceId !== 'string' &&
    data?.broad !== true;
  return random() * (assetOnly ? ASSET_FRAME_MAX_DELAY_MS : BROAD_FRAME_MAX_DELAY_MS);
}

/**
 * Re-reads the Space list and every asset list view (Recent included), never one file's
 * detail: the open file's own re-read belongs to `useAssetRecheck`, and a frame naming
 * another file must not touch it. Both list kinds sit under the `assets` prefix beside
 * `detail`, so they are named by their own segments.
 */
function refreshLists(queryClient: QueryClient, epoch: number): Promise<void> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: workspaceKeys.spaces(epoch) }),
    queryClient.invalidateQueries({ queryKey: [...workspaceKeys.assets(epoch), 'list'] }),
    queryClient.invalidateQueries({ queryKey: [...workspaceKeys.assets(epoch), 'recent'] }),
  ]).then(() => undefined);
}

/**
 * Refreshes the Space list (sidebar included) and the asset lists when a revocation frame
 * lands, whether or not a file is open: the frame that closes the open file must not leave
 * the lost Space in the sidebar and its files in the list until the next read. A burst of
 * frames coalesces into one refresh round, and a frame that lands while a timer waits never
 * pushes the refresh later. The wait lives in a ref, so a socket change cannot drop it; the
 * fire checks the session epoch it was scheduled under, and unmount or a session switch
 * clears what is left, so no refresh lands in another session's cache.
 */
export function useAccessRevokedLists(): void {
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  const ws = useRuntime().ws;
  const { canAccess } = useAccess();
  const enabled = canAccess('workspace');

  const epochRef = useRef(epoch);
  epochRef.current = epoch;
  const queryClientRef = useRef(queryClient);
  queryClientRef.current = queryClient;
  const pendingRef = useRef<{
    timer: ReturnType<typeof setTimeout>;
    firesAt: number;
    epoch: number;
  } | null>(null);

  // A session switch retires the waiting timer: its refresh belonged to the last session.
  useEffect(() => {
    const pending = pendingRef.current;
    if (pending && pending.epoch !== epoch) {
      clearTimeout(pending.timer);
      pendingRef.current = null;
    }
  }, [epoch]);

  useEffect(() => {
    if (!ws || !enabled) return;
    const offFrame = ws.onFrame((frame) => {
      const delay = listRefreshDelayMs(frame, Math.random);
      if (delay === null) return;
      const scheduledEpoch = epochRef.current;
      const at = Date.now() + delay;
      const pending = pendingRef.current;
      if (pending?.epoch === scheduledEpoch && at >= pending.firesAt) return;
      if (pending) clearTimeout(pending.timer);
      const timer = setTimeout(() => {
        if (pendingRef.current?.timer === timer) pendingRef.current = null;
        if (epochRef.current === scheduledEpoch) {
          void refreshLists(queryClientRef.current, scheduledEpoch);
        }
      }, delay);
      pendingRef.current = { timer, firesAt: at, epoch: scheduledEpoch };
    });
    // The waiting timer is not cleared here: it lives in the ref, so a socket change cannot
    // lose the refresh. Unmount (below) and a session switch (above) clear what is left.
    return offFrame;
  }, [ws, enabled]);

  useEffect(
    () => () => {
      if (pendingRef.current) clearTimeout(pendingRef.current.timer);
      pendingRef.current = null;
    },
    []
  );
}
