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
interface ListRefreshRequest {
  delayMs: number;
  /** Whether the frame can reach many people, so its Space-list refresh keeps the broad window. */
  broad: boolean;
}

function listRefreshRequest(frame: unknown, random: () => number): ListRefreshRequest | null {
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
  return {
    delayMs: random() * (assetOnly ? ASSET_FRAME_MAX_DELAY_MS : BROAD_FRAME_MAX_DELAY_MS),
    broad: !assetOnly,
  };
}

export function listRefreshDelayMs(frame: unknown, random: () => number): number | null {
  return listRefreshRequest(frame, random)?.delayMs ?? null;
}

/**
 * Starts a fresh read for one key prefix after a frame, never joining a read that started
 * before it: cancelling first reverts to the data on screen, then the refetch reads again,
 * so a pre-revocation answer still in flight cannot land as the refresh (`useAssetRecheck`
 * cancels the same way for the open file). Only active lists refetch; a list nobody is
 * showing is stale at once and re-reads when it next mounts.
 */
async function refetchAfterCancel(queryClient: QueryClient, queryKey: readonly unknown[]): Promise<void> {
  await queryClient.cancelQueries({ queryKey });
  await queryClient.refetchQueries({ queryKey, type: 'active' });
}

function refreshSpaces(queryClient: QueryClient, epoch: number): Promise<void> {
  return refetchAfterCancel(queryClient, workspaceKeys.spaces(epoch));
}

/**
 * Re-reads every asset list view (Recent included), never one file's detail: the open
 * file's own re-read belongs to `useAssetRecheck`, and a frame naming another file must not
 * touch it. Both list kinds sit under the `assets` prefix beside `detail`, so they are named
 * by their own segments.
 */
function refreshAssetLists(queryClient: QueryClient, epoch: number): Promise<void> {
  return Promise.all([
    refetchAfterCancel(queryClient, [...workspaceKeys.assets(epoch), 'list']),
    refetchAfterCancel(queryClient, [...workspaceKeys.assets(epoch), 'recent']),
  ]).then(() => undefined);
}

interface PendingRefresh {
  timer: ReturnType<typeof setTimeout>;
  firesAt: number;
  epoch: number;
}

interface PendingSpacesRefresh extends PendingRefresh {
  broad: boolean;
}

/**
 * Refreshes the Space list (sidebar included) and the asset lists when a revocation frame
 * lands, whether or not a file is open: the frame that closes the open file must not leave
 * the lost Space in the sidebar and its files in the list until the next read. A burst of
 * frames coalesces into one refresh round per list, and a frame that lands while a timer
 * waits never pushes the refresh later — except that a single-asset frame never shortens a
 * broad frame's Space-list window, in either arrival order, so a bulk removal still spreads
 * its Space reads over seconds. The waits live in refs, so a socket change cannot drop them;
 * a fire checks the session epoch it was scheduled under, and unmount or a session switch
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
  const pendingSpacesRef = useRef<PendingSpacesRefresh | null>(null);
  const pendingAssetsRef = useRef<PendingRefresh | null>(null);

  // A session switch retires the waiting timers: their refreshes belonged to the last session.
  useEffect(() => {
    for (const pending of [pendingSpacesRef.current, pendingAssetsRef.current]) {
      if (pending && pending.epoch !== epoch) clearTimeout(pending.timer);
    }
    if (pendingSpacesRef.current?.epoch !== epoch) pendingSpacesRef.current = null;
    if (pendingAssetsRef.current?.epoch !== epoch) pendingAssetsRef.current = null;
  }, [epoch]);

  useEffect(() => {
    if (!ws || !enabled) return;
    const offFrame = ws.onFrame((frame) => {
      const request = listRefreshRequest(frame, Math.random);
      if (!request) return;
      const scheduledEpoch = epochRef.current;
      const at = Date.now() + request.delayMs;

      // Asset lists: the earliest frame wins, whichever kind it is.
      const pendingAssets = pendingAssetsRef.current;
      if (!(pendingAssets?.epoch === scheduledEpoch && at >= pendingAssets.firesAt)) {
        if (pendingAssets) clearTimeout(pendingAssets.timer);
        const timer = setTimeout(() => {
          if (pendingAssetsRef.current?.timer === timer) pendingAssetsRef.current = null;
          if (epochRef.current === scheduledEpoch) {
            void refreshAssetLists(queryClientRef.current, scheduledEpoch);
          }
        }, request.delayMs);
        pendingAssetsRef.current = { timer, firesAt: at, epoch: scheduledEpoch };
      }

      // Space list: a pending broad window is never shortened by a single-asset frame, and a
      // broad frame arriving after a narrow one takes the window over at its own later time.
      // Within one kind, the earlier time wins, as before.
      const pendingSpaces = pendingSpacesRef.current;
      const keepPendingSpaces =
        pendingSpaces?.epoch === scheduledEpoch &&
        (pendingSpaces.broad
          ? !request.broad || at >= pendingSpaces.firesAt
          : !request.broad && at >= pendingSpaces.firesAt);
      if (!keepPendingSpaces) {
        if (pendingSpaces) clearTimeout(pendingSpaces.timer);
        const timer = setTimeout(() => {
          if (pendingSpacesRef.current?.timer === timer) pendingSpacesRef.current = null;
          if (epochRef.current === scheduledEpoch) {
            void refreshSpaces(queryClientRef.current, scheduledEpoch);
          }
        }, request.delayMs);
        pendingSpacesRef.current = { timer, firesAt: at, epoch: scheduledEpoch, broad: request.broad };
      }
    });
    // The waiting timers are not cleared here: they live in the refs, so a socket change cannot
    // lose the refresh. Unmount (below) and a session switch (above) clear what is left.
    return offFrame;
  }, [ws, enabled]);

  useEffect(
    () => () => {
      if (pendingSpacesRef.current) clearTimeout(pendingSpacesRef.current.timer);
      pendingSpacesRef.current = null;
      if (pendingAssetsRef.current) clearTimeout(pendingAssetsRef.current.timer);
      pendingAssetsRef.current = null;
    },
    []
  );
}
