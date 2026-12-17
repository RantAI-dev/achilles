// Hooks for asset grants: paging, the no-retry rule on 403/404, and which reads a write refreshes.
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { API_ONLY, envelope, scriptedRuntime, tick, type Route } from '../../../auth/__tests__/fakeServer';
import { resetAllStores } from '../../../store/resetRegistry';
import { AccessProvider } from '../../AccessProvider';
import { RuntimeProvider } from '../../RuntimeProvider';
import type { AssetGrantPageResponse, AssetGrantResponse } from '../../clients/workspace';
import { useCreateGrant, useRemoveGrant, useUpdateGrant, useWorkspaceGrants } from '../useWorkspaceGrants';
import { workspaceKeys } from '../workspaceKeys';

const ASSET = 'asset-1';
const GRANTS_FIRST = `GET /v1/workspace/assets/${ASSET}/grants?limit=50`;
const GRANTS_SECOND = `GET /v1/workspace/assets/${ASSET}/grants?limit=50&cursor=c1`;

function grant(overrides: Partial<AssetGrantResponse> = {}): AssetGrantResponse {
  return {
    id: 'g1',
    subject: { type: 'user', id: 'u-maya', displayName: 'Maya', email: 'maya@rantai.test' },
    role: 'viewer',
    grantedBy: 'u-owner',
    createdAt: '2026-11-11T08:30:00.000Z',
    ...overrides,
  };
}

function page(data: AssetGrantResponse[], nextCursor: string | null): AssetGrantPageResponse {
  return { data, nextCursor };
}

/**
 * A scripted runtime behind the real providers. The client is a plain `new QueryClient()`:
 * its default retry (3) applies, so a single call proves the list hook's own no-retry rule.
 * `retryDelay` is only shortened so a retried failure settles inside the test budget.
 */
function harness(routes: Record<string, Route>) {
  const { runtime, calls } = scriptedRuntime(routes, { migrated: ['workspace'] });
  runtime.setCapabilities(['workspace']);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retryDelay: 10 } } });
  function wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['workspace']} migrated={['workspace']}>
            {children}
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
  }
  return { calls, queryClient, wrapper };
}

function listCalls(calls: { key: string }[]): string[] {
  return calls.filter((c) => c.key.startsWith(`GET /v1/workspace/assets/${ASSET}/grants`)).map((c) => c.key);
}

afterEach(async () => {
  cleanup();
  resetAllStores();
  await tick(10);
});

describe('useWorkspaceGrants', () => {
  it('pages by cursor through nextCursor', async () => {
    const { calls, wrapper } = harness({
      [GRANTS_FIRST]: () => Response.json(page([grant()], 'c1')),
      [GRANTS_SECOND]: () => Response.json(page([grant({ id: 'g2', role: 'editor' })], null)),
    });

    const { result } = renderHook(() => useWorkspaceGrants(ASSET), { wrapper });
    await waitFor(() => expect(result.current.data?.pages).toHaveLength(1));
    expect(result.current.data?.pages[0].data.map((g) => g.id)).toEqual(['g1']);

    await act(async () => {
      await result.current.fetchNextPage();
    });
    await waitFor(() => expect(result.current.data?.pages).toHaveLength(2));
    expect(result.current.data?.pages.flatMap((p) => p.data.map((g) => g.role))).toEqual(['viewer', 'editor']);
    expect(listCalls(calls)).toEqual([GRANTS_FIRST, GRANTS_SECOND]);
  });

  it('does not retry a 403 or a 404 on the list', async () => {
    for (const [status, code] of [
      [403, 'permission_denied'],
      [404, 'not_found'],
    ] as const) {
      const { calls, wrapper } = harness({
        [GRANTS_FIRST]: () => envelope(status, code),
      });
      const { result, unmount } = renderHook(() => useWorkspaceGrants(ASSET), { wrapper });
      await waitFor(() => expect(result.current.isError).toBe(true));
      await tick(50);
      expect(listCalls(calls)).toEqual([GRANTS_FIRST]);
      expect(result.current.error).toMatchObject({ status, code });
      unmount();
    }
  });

  it('retries other failures', async () => {
    let attempts = 0;
    const { calls, wrapper } = harness({
      [GRANTS_FIRST]: () => {
        attempts += 1;
        return attempts < 3 ? envelope(500, 'internal') : Response.json(page([], null));
      },
    });

    const { result } = renderHook(() => useWorkspaceGrants(ASSET), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true), { timeout: 5000 });
    expect(listCalls(calls)).toHaveLength(3);
  });
});

describe('grant writes', () => {
  it('create and update refresh the grant list and send the typed bodies', async () => {
    const { calls, wrapper } = harness({
      [GRANTS_FIRST]: () => Response.json(page([grant()], null)),
      [`POST /v1/workspace/assets/${ASSET}/grants`]: () => Response.json(grant({ id: 'g2' }), { status: 201 }),
      [`PATCH /v1/workspace/assets/${ASSET}/grants/g1`]: () => Response.json(grant({ role: 'editor' })),
    });

    const { result } = renderHook(
      () => ({ list: useWorkspaceGrants(ASSET), create: useCreateGrant(), update: useUpdateGrant() }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.list.data?.pages).toHaveLength(1));
    expect(listCalls(calls)).toHaveLength(1);

    await act(async () => {
      await result.current.create.mutateAsync({ assetId: ASSET, body: { email: 'maya@rantai.test', role: 'viewer' } });
    });
    await waitFor(() => expect(listCalls(calls)).toHaveLength(2));

    await act(async () => {
      await result.current.update.mutateAsync({ assetId: ASSET, grantId: 'g1', body: { role: 'editor' } });
    });
    await waitFor(() => expect(listCalls(calls)).toHaveLength(3));

    expect(calls.find((c) => c.key.startsWith('POST '))?.body).toEqual({ email: 'maya@rantai.test', role: 'viewer' });
    expect(calls.find((c) => c.key.startsWith('PATCH '))).toMatchObject({
      key: `PATCH /v1/workspace/assets/${ASSET}/grants/g1`,
      body: { role: 'editor' },
    });
  });

  it('removing refreshes the grant list; leaving also refreshes the asset reads', async () => {
    const { calls, queryClient, wrapper } = harness({
      [GRANTS_FIRST]: () => Response.json(page([grant()], null)),
      [`DELETE /v1/workspace/assets/${ASSET}/grants/g1`]: () => new Response(null, { status: 204 }),
    });

    const { result } = renderHook(() => ({ list: useWorkspaceGrants(ASSET), remove: useRemoveGrant() }), { wrapper });
    await waitFor(() => expect(result.current.list.data?.pages).toHaveLength(1));
    const assetKey = workspaceKeys.asset(0, ASSET);
    const listKey = workspaceKeys.assetList(0, { view: 'shared_with_me' });
    const otherPersonaKey = workspaceKeys.grantList(1, ASSET);
    queryClient.setQueryData(listKey, { pages: [], pageParams: [] });
    queryClient.setQueryData(otherPersonaKey, { pages: [], pageParams: [] });

    queryClient.setQueryData(assetKey, { id: ASSET, title: 'Draft' });
    await act(async () => {
      await result.current.remove.mutateAsync({ assetId: ASSET, grantId: 'g1' });
    });
    await waitFor(() => expect(listCalls(calls)).toHaveLength(2));
    expect(queryClient.getQueryState(assetKey)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(false);

    queryClient.setQueryData(assetKey, { id: ASSET, title: 'Draft' });
    await act(async () => {
      await result.current.remove.mutateAsync({ assetId: ASSET, grantId: 'g1', leaving: true });
    });
    await waitFor(() => expect(queryClient.getQueryState(assetKey)?.isInvalidated).toBe(true));
    expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(otherPersonaKey)?.isInvalidated).toBe(false);
  });

  it('removing percent-encodes the ids', async () => {
    const { calls, wrapper } = harness({
      'DELETE /v1/workspace/assets/a%2Fb/grants/g%2F1': () => new Response(null, { status: 204 }),
    });

    const { result } = renderHook(() => useRemoveGrant(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ assetId: 'a/b', grantId: 'g/1' });
    });
    expect(calls.map((c) => c.key)).toEqual(['DELETE /v1/workspace/assets/a%2Fb/grants/g%2F1']);
  });
});
