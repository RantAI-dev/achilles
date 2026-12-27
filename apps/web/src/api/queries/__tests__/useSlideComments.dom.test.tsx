// The comment hooks of a deck: the capability that routes them, the routes they ask, and a cache that
// no Doc read shares.
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { API_ONLY, scriptedRuntime, tick } from '../../../auth/__tests__/fakeServer';
import { SessionContext } from '../../../auth/SessionContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { AccessProvider } from '../../AccessProvider';
import type { SlideThreadResponse } from '../../clients/docComments';
import { RuntimeProvider } from '../../RuntimeProvider';
import { commentKeys } from '../docCommentKeys';
import { slideThreadHooks, threadRows } from '../useDocComments';
import { useSlideCommentWrites } from '../useDocCommentWrites';
import { useMentionCandidates } from '../useMentionCandidates';

const thread = { id: 't-1', isResolved: false, anchor: { pageId: 's1', elementId: null } } as SlideThreadResponse;

afterEach(async () => {
  cleanup();
  resetAllStores();
  await tick(10);
});

describe('slide comment hooks', () => {
  it('list, create and search on the slides routes, and keep the new thread in the cache of the deck', async () => {
    const { runtime, calls } = scriptedRuntime(
      {
        'GET /v1/slides/a-1/comment-threads?status=open&limit=50': () => Response.json({ data: [], nextCursor: null }),
        'POST /v1/slides/a-1/comment-threads': () => Response.json(thread, { status: 201 }),
        'GET /v1/slides/a-1/mention-candidates?scope=comments': () => Response.json({ data: [], nextCursor: null }),
      },
      { migrated: ['slides.comments'] },
    );
    runtime.setCapabilities(['slides.comments']);
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['slides.comments']} migrated={['slides.comments']}>
            <SessionContext.Provider value={{ me: null, signOut: async () => {} }}>{children}</SessionContext.Provider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    const { result } = renderHook(
      () => {
        const list = slideThreadHooks.useThreadList('a-1', 'open', true);
        useMentionCandidates('a-1', 'comments', '', 'slides');
        return {
          // Read while rendering, so a change of the list renders again.
          listed: list.isSuccess ? threadRows(list.data) : null,
          cache: slideThreadHooks.useCommentCache('a-1'),
          writes: useSlideCommentWrites('a-1'),
        };
      },
      { wrapper },
    );
    await waitFor(() => expect(result.current.listed).toEqual([]));

    await act(async () => {
      const made = await result.current.writes.createThread({ anchor: { pageId: 's1' }, body: 'b' }, 'k-1');
      result.current.cache.upsert(made);
    });

    await waitFor(() => expect(result.current.listed).toEqual([thread]));
    expect(queryClient.getQueryData<SlideThreadResponse>(commentKeys.slides.thread(0, 'a-1', 't-1'))).toEqual(thread);
    expect(queryClient.getQueriesData({ queryKey: commentKeys.docs.all(0, 'a-1') })).toEqual([]);
    expect([...new Set(calls.map((c) => c.key))].sort()).toEqual([
      'GET /v1/slides/a-1/comment-threads?status=open&limit=50',
      'GET /v1/slides/a-1/mention-candidates?scope=comments',
      'POST /v1/slides/a-1/comment-threads',
    ]);
  });
});
