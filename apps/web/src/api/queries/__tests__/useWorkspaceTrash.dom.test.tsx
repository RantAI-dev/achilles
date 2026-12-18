// Hooks for Trash: the storage read, and which cached reads a trash, restore, purge or empty refreshes.
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { API_ONLY, ME, envelope, scriptedRuntime, tick, type MeResponse, type Route } from '../../../auth/__tests__/fakeServer';
import { SessionContext } from '../../../auth/SessionContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { AccessProvider } from '../../AccessProvider';
import { RuntimeProvider } from '../../RuntimeProvider';
import {
  useEmptyTrash,
  usePurgeAsset,
  useRestoreAsset,
  useTrashAsset,
  useWorkspaceStorage,
} from '../useWorkspaceTrash';
import { workspaceKeys } from '../workspaceKeys';

const ASSET = 'asset-1';
const STORAGE = { usedBytes: 12, activeBytes: 10, trashBytes: 2, limitBytes: 100 };

function harness(routes: Record<string, Route>, session?: { me: MeResponse | null }) {
  const { runtime, calls } = scriptedRuntime(routes, { migrated: ['workspace'] });
  runtime.setCapabilities(['workspace']);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retryDelay: 10 } } });
  function wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['workspace']} migrated={['workspace']}>
            <SessionContext.Provider value={{ me: session?.me ?? null, signOut: async () => {} }}>
              {children}
            </SessionContext.Provider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
  }
  return { calls, queryClient, wrapper };
}

/** Seeds the reads a Trash write must refresh, at the epoch the hooks read (0 without a session). */
function seedReads(queryClient: QueryClient): void {
  queryClient.setQueryData(workspaceKeys.assetList(0, { view: 'my_drive' }), { pages: [], pageParams: [] });
  queryClient.setQueryData(workspaceKeys.asset(0, ASSET), {});
  queryClient.setQueryData(workspaceKeys.storage(0), STORAGE);
  queryClient.setQueryData(workspaceKeys.fileUrl(0, ASSET, 'v-1', null), 'https://example/a-1');
  queryClient.setQueryData(
    workspaceKeys.fileUrl(0, ASSET, null, null, 'inline', 'thumbnail'),
    'https://example/a-1-thumb'
  );
}

const invalidated = (client: QueryClient, key: readonly unknown[]) => client.getQueryState(key)?.isInvalidated;

afterEach(async () => {
  cleanup();
  resetAllStores();
  await tick(10);
});

describe('useWorkspaceTrash', () => {
  it('reads the storage figures, and stays quiet while disabled (the guest case)', async () => {
    const { calls, wrapper } = harness({
      'GET /v1/workspace/storage': () => Response.json(STORAGE),
    });

    const disabled = renderHook(() => useWorkspaceStorage({ enabled: false }), { wrapper });
    await tick(20);
    expect(disabled.result.current.fetchStatus).toBe('idle');
    expect(calls).toEqual([]);
    disabled.unmount();

    const { result } = renderHook(() => useWorkspaceStorage(), { wrapper });
    await waitFor(() => expect(result.current.data).toEqual(STORAGE));
    expect(calls.map((c) => c.key)).toEqual(['GET /v1/workspace/storage']);
  });

  it('a guest session makes no storage request, though workspace access allows it', async () => {
    const me: MeResponse = { ...ME, organization: { ...ME.organization, role: 'guest' } };
    const { calls, wrapper } = harness(
      {
        'GET /v1/workspace/storage': () => Response.json(STORAGE),
      },
      { me }
    );

    const { result } = renderHook(() => useWorkspaceStorage(), { wrapper });
    await tick(20);
    expect(result.current.fetchStatus).toBe('idle');
    expect(calls).toEqual([]);
  });

  it('trashing and restoring refresh the asset reads and the storage figures', async () => {
    const { calls, queryClient, wrapper } = harness({
      [`POST /v1/workspace/assets/${ASSET}/trash`]: () => Response.json({ id: ASSET, trashedAt: '2026-11-11T08:30:00.000Z' }),
      [`POST /v1/workspace/assets/${ASSET}/restore`]: () => Response.json({ id: ASSET, trashedAt: null }),
    });
    seedReads(queryClient);

    const trash = renderHook(() => useTrashAsset(), { wrapper });
    await act(async () => {
      await trash.result.current.mutateAsync(ASSET);
    });
    expect(invalidated(queryClient, workspaceKeys.asset(0, ASSET))).toBe(true);
    expect(invalidated(queryClient, workspaceKeys.storage(0))).toBe(true);
    expect(queryClient.getQueryState(workspaceKeys.fileUrl(0, ASSET, 'v-1', null))).toBeDefined();
    expect(
      queryClient.getQueryState(workspaceKeys.fileUrl(0, ASSET, null, null, 'inline', 'thumbnail'))
    ).toBeDefined();
    trash.unmount();

    // Clear the trash step's invalidations and re-seed, so only the restore can set them again.
    queryClient.removeQueries({ queryKey: workspaceKeys.all(0) });
    seedReads(queryClient);
    expect(invalidated(queryClient, workspaceKeys.assetList(0, { view: 'my_drive' }))).toBe(false);
    expect(invalidated(queryClient, workspaceKeys.asset(0, ASSET))).toBe(false);
    expect(invalidated(queryClient, workspaceKeys.storage(0))).toBe(false);

    const restore = renderHook(() => useRestoreAsset(), { wrapper });
    await act(async () => {
      await restore.result.current.mutateAsync(ASSET);
    });
    expect(invalidated(queryClient, workspaceKeys.assetList(0, { view: 'my_drive' }))).toBe(true);
    expect(invalidated(queryClient, workspaceKeys.asset(0, ASSET))).toBe(true);
    expect(invalidated(queryClient, workspaceKeys.storage(0))).toBe(true);
    expect(calls.map((c) => c.key)).toEqual([
      `POST /v1/workspace/assets/${ASSET}/trash`,
      `POST /v1/workspace/assets/${ASSET}/restore`,
    ]);
  });

  it('purging drops the file’s cached inline URL', async () => {
    const { calls, queryClient, wrapper } = harness({
      [`DELETE /v1/workspace/assets/${ASSET}`]: () => new Response(null, { status: 204 }),
    });
    seedReads(queryClient);

    const { result } = renderHook(() => usePurgeAsset(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync(ASSET);
    });

    expect(calls.map((c) => c.key)).toEqual([`DELETE /v1/workspace/assets/${ASSET}`]);
    expect(queryClient.getQueryState(workspaceKeys.fileUrl(0, ASSET, 'v-1', null))).toBeUndefined();
    expect(
      queryClient.getQueryState(workspaceKeys.fileUrl(0, ASSET, null, null, 'inline', 'thumbnail'))
    ).toBeUndefined();
    expect(invalidated(queryClient, workspaceKeys.storage(0))).toBe(true);
    expect(invalidated(queryClient, workspaceKeys.asset(0, ASSET))).toBe(true);
  });

  it('emptying Trash posts once and refreshes the asset reads and storage', async () => {
    const { calls, queryClient, wrapper } = harness({
      'POST /v1/workspace/trash/empty': () =>
        Response.json({ purgedCount: 3, skippedHeldCount: 0, failedCount: 0, hasMore: false }),
    });
    seedReads(queryClient);

    const { result } = renderHook(() => useEmptyTrash(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync(undefined);
    });

    expect(calls.map((c) => c.key)).toEqual(['POST /v1/workspace/trash/empty']);
    expect(queryClient.getQueryState(workspaceKeys.fileUrl(0, ASSET, 'v-1', null))).toBeUndefined();
    expect(
      queryClient.getQueryState(workspaceKeys.fileUrl(0, ASSET, null, null, 'inline', 'thumbnail'))
    ).toBeUndefined();
    expect(invalidated(queryClient, workspaceKeys.storage(0))).toBe(true);
    expect(invalidated(queryClient, workspaceKeys.asset(0, ASSET))).toBe(true);
  });

  it('restoring an already-restored asset (409 conflict) rereads the lists', async () => {
    const { queryClient, wrapper } = harness({
      [`POST /v1/workspace/assets/${ASSET}/restore`]: () => envelope(409, 'conflict'),
    });
    seedReads(queryClient);

    const restore = renderHook(() => useRestoreAsset(), { wrapper });
    await act(async () => {
      await expect(restore.result.current.mutateAsync(ASSET)).rejects.toThrow();
    });

    expect(invalidated(queryClient, workspaceKeys.assetList(0, { view: 'my_drive' }))).toBe(true);
    expect(invalidated(queryClient, workspaceKeys.asset(0, ASSET))).toBe(true);
  });

  it('restoring an asset purged elsewhere (404) rereads the lists', async () => {
    const { queryClient, wrapper } = harness({
      [`POST /v1/workspace/assets/${ASSET}/restore`]: () => envelope(404, 'not_found'),
    });
    seedReads(queryClient);

    const restore = renderHook(() => useRestoreAsset(), { wrapper });
    await act(async () => {
      await expect(restore.result.current.mutateAsync(ASSET)).rejects.toThrow();
    });

    expect(invalidated(queryClient, workspaceKeys.assetList(0, { view: 'my_drive' }))).toBe(true);
  });

  it('purging an asset restored elsewhere (409 conflict) rereads the lists', async () => {
    const { queryClient, wrapper } = harness({
      [`DELETE /v1/workspace/assets/${ASSET}`]: () => envelope(409, 'conflict'),
    });
    seedReads(queryClient);

    const purge = renderHook(() => usePurgeAsset(), { wrapper });
    await act(async () => {
      await expect(purge.result.current.mutateAsync(ASSET)).rejects.toThrow();
    });

    expect(invalidated(queryClient, workspaceKeys.assetList(0, { view: 'my_drive' }))).toBe(true);
  });

  it('purging an already-purged asset (404) rereads the lists', async () => {
    const { queryClient, wrapper } = harness({
      [`DELETE /v1/workspace/assets/${ASSET}`]: () => envelope(404, 'not_found'),
    });
    seedReads(queryClient);

    const purge = renderHook(() => usePurgeAsset(), { wrapper });
    await act(async () => {
      await expect(purge.result.current.mutateAsync(ASSET)).rejects.toThrow();
    });

    expect(invalidated(queryClient, workspaceKeys.assetList(0, { view: 'my_drive' }))).toBe(true);
    expect(invalidated(queryClient, workspaceKeys.asset(0, ASSET))).toBe(true);
  });
});
