// Hooks for share links: paging, the no-retry rule on 403/404, which reads a write refreshes,
// and that a token never reaches a query key or a URL.
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { API_ONLY, envelope, scriptedRuntime, tick, type Route } from '../../../auth/__tests__/fakeServer';
import { resetAllStores } from '../../../store/resetRegistry';
import { AccessProvider } from '../../AccessProvider';
import { RuntimeProvider } from '../../RuntimeProvider';
import type {
  CreatedShareLinkResponse,
  OpenedShareLinkResponse,
  ShareLinkPageResponse,
  ShareLinkResponse,
} from '../../clients/workspace';
import {
  useCreateShareLink,
  useOpenShareLink,
  useRevokeShareLink,
  useUpdateShareLink,
  useWorkspaceShareLinks,
} from '../useWorkspaceShareLinks';

const ASSET = 'asset-1';
const TOKEN = 'token-that-must-not-be-keyed';
const LINKS_FIRST = `GET /v1/workspace/assets/${ASSET}/share-links?limit=50`;
const LINKS_SECOND = `GET /v1/workspace/assets/${ASSET}/share-links?limit=50&cursor=c1`;

function link(overrides: Partial<ShareLinkResponse> = {}): ShareLinkResponse {
  return {
    id: 'l1',
    role: 'viewer',
    audience: 'members',
    expiresAt: null,
    status: 'live',
    createdBy: 'u-owner',
    createdAt: '2026-11-11T08:30:00.000Z',
    ...overrides,
  };
}

function page(data: ShareLinkResponse[], nextCursor: string | null): ShareLinkPageResponse {
  return { data, nextCursor };
}

function created(overrides: Partial<CreatedShareLinkResponse> = {}): CreatedShareLinkResponse {
  return {
    id: 'l2',
    token: TOKEN,
    url: `/share/${TOKEN}`,
    role: 'viewer',
    audience: 'members',
    expiresAt: null,
    createdBy: 'u-owner',
    createdAt: '2026-11-11T08:30:00.000Z',
    ...overrides,
  };
}

function opened(): OpenedShareLinkResponse {
  return {
    asset: {
      id: ASSET,
      kind: 'doc',
      title: 'Draft',
      owner: { id: 'u-owner', displayName: 'Owner' },
      space: null,
      aiExcluded: false,
      spaceScope: 'my_drive',
      isStarred: false,
      createdAt: '2026-11-11T08:30:00.000Z',
      updatedAt: '2026-11-11T08:30:00.000Z',
      trashedAt: null,
      purgeAt: null,
      access: { role: 'editor', canRename: false, canMove: false, canShare: false, canDuplicate: false },
    },
    link: { id: 'l1', role: 'editor', expiresAt: null },
  } as unknown as OpenedShareLinkResponse;
}

/**
 * A scripted runtime behind the real providers. The client is a plain `new QueryClient()`:
 * its default retry (3) applies, so a single call proves the list hook's own no-retry rule.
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
  return calls.filter((c) => c.key.startsWith(`GET /v1/workspace/assets/${ASSET}/share-links`)).map((c) => c.key);
}

/** Every query key in the cache, flattened: a token must appear in none of them. */
function allQueryKeys(queryClient: QueryClient): string {
  return queryClient
    .getQueryCache()
    .getAll()
    .map((query) => JSON.stringify(query.queryKey))
    .join(' ');
}

afterEach(async () => {
  cleanup();
  resetAllStores();
  await tick(10);
});

describe('useWorkspaceShareLinks', () => {
  it('pages by cursor through nextCursor', async () => {
    const { calls, wrapper } = harness({
      [LINKS_FIRST]: () => Response.json(page([link()], 'c1')),
      [LINKS_SECOND]: () => Response.json(page([link({ id: 'l2', role: 'editor' })], null)),
    });

    const { result } = renderHook(() => useWorkspaceShareLinks(ASSET), { wrapper });
    await waitFor(() => expect(result.current.data?.pages).toHaveLength(1));
    expect(result.current.data?.pages[0].data.map((l) => l.id)).toEqual(['l1']);

    await act(async () => {
      await result.current.fetchNextPage();
    });
    await waitFor(() => expect(result.current.data?.pages).toHaveLength(2));
    expect(result.current.data?.pages.flatMap((p) => p.data.map((l) => l.role))).toEqual(['viewer', 'editor']);
    expect(listCalls(calls)).toEqual([LINKS_FIRST, LINKS_SECOND]);
  });

  it('does not retry a 403 or a 404 on the list', async () => {
    for (const [status, code] of [
      [403, 'permission_denied'],
      [404, 'not_found'],
    ] as const) {
      const { calls, wrapper } = harness({
        [LINKS_FIRST]: () => envelope(status, code),
      });
      const { result, unmount } = renderHook(() => useWorkspaceShareLinks(ASSET), { wrapper });
      await waitFor(() => expect(result.current.isError).toBe(true));
      await tick(50);
      expect(listCalls(calls)).toEqual([LINKS_FIRST]);
      expect(result.current.error).toMatchObject({ status, code });
      unmount();
    }
  });
});

describe('share-link writes', () => {
  it('create, update and revoke refresh the link list and send the typed bodies', async () => {
    const { calls, wrapper } = harness({
      [LINKS_FIRST]: () => Response.json(page([link()], null)),
      [`POST /v1/workspace/assets/${ASSET}/share-links`]: () => Response.json(created(), { status: 201 }),
      [`PATCH /v1/workspace/assets/${ASSET}/share-links/l1`]: () => Response.json(link({ role: 'editor' })),
      [`DELETE /v1/workspace/assets/${ASSET}/share-links/l1`]: () => new Response(null, { status: 204 }),
    });

    const { result } = renderHook(
      () => ({
        list: useWorkspaceShareLinks(ASSET),
        create: useCreateShareLink(),
        update: useUpdateShareLink(),
        revoke: useRevokeShareLink(),
      }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.list.data?.pages).toHaveLength(1));
    expect(listCalls(calls)).toHaveLength(1);

    await act(async () => {
      await result.current.create.mutateAsync({ assetId: ASSET, body: { role: 'viewer' } });
    });
    await waitFor(() => expect(listCalls(calls)).toHaveLength(2));

    await act(async () => {
      await result.current.update.mutateAsync({ assetId: ASSET, linkId: 'l1', body: { role: 'editor' } });
    });
    await waitFor(() => expect(listCalls(calls)).toHaveLength(3));

    await act(async () => {
      await result.current.revoke.mutateAsync({ assetId: ASSET, linkId: 'l1' });
    });
    await waitFor(() => expect(listCalls(calls)).toHaveLength(4));

    expect(calls.find((c) => c.key.startsWith('POST '))?.body).toEqual({ role: 'viewer' });
    expect(calls.find((c) => c.key.startsWith('PATCH '))).toMatchObject({
      key: `PATCH /v1/workspace/assets/${ASSET}/share-links/l1`,
      body: { role: 'editor' },
    });
  });

  it('revoking percent-encodes the ids', async () => {
    const { calls, wrapper } = harness({
      'DELETE /v1/workspace/assets/a%2Fb/share-links/l%2F1': () => new Response(null, { status: 204 }),
    });

    const { result } = renderHook(() => useRevokeShareLink(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ assetId: 'a/b', linkId: 'l/1' });
    });
    expect(calls.map((c) => c.key)).toEqual(['DELETE /v1/workspace/assets/a%2Fb/share-links/l%2F1']);
  });

  it('opening sends the token in the body only: no query key and no URL carries it', async () => {
    const { calls, queryClient, wrapper } = harness({
      [LINKS_FIRST]: () => Response.json(page([link()], null)),
      'POST /v1/workspace/share-links/open': () => Response.json(opened()),
    });

    const { result } = renderHook(() => ({ list: useWorkspaceShareLinks(ASSET), open: useOpenShareLink() }), { wrapper });
    await waitFor(() => expect(result.current.list.data?.pages).toHaveLength(1));

    await act(async () => {
      await result.current.open.mutateAsync({ token: TOKEN });
    });
    await waitFor(() => expect(result.current.open.isSuccess).toBe(true));

    const post = calls.find((c) => c.key.startsWith('POST '));
    expect(post?.key).toBe('POST /v1/workspace/share-links/open');
    expect(post?.body).toEqual({ token: TOKEN });
    expect(calls.some((c) => c.key.includes(TOKEN))).toBe(false);
    expect(allQueryKeys(queryClient)).not.toContain(TOKEN);
    // An open changes no list, so none is read again.
    expect(queryClient.isFetching()).toBe(0);
    expect(listCalls(calls)).toHaveLength(1);
  });
});
