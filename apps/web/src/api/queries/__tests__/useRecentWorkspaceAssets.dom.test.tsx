// The Recent merge on the demo door: My Drive, Shared with Me, and the first Spaces, newest
// first. Each test gets a fresh demo runtime, so the fixtures answer exactly as seeded.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { AccessProvider } from '../../AccessProvider';
import { RuntimeProvider } from '../../RuntimeProvider';
import { createAppRuntime } from '../../runtime';
import { createDemoRuntime } from '../../../demo';
import { useRecentWorkspaceAssets, type RecentAssetsQuery } from '../useRecentWorkspaceAssets';

const ENGINEERING_SPACE = '00637132-63b1-519f-89a2-5521e22275b6';

afterEach(() => cleanup());

/**
 * The hook on a fresh demo door; `failEngineering` answers that Space's list with a 500, and
 * `flipStars.on` flips the star of every My Drive row in the answer, a change no other field shows.
 */
function renderRecent(
  query: RecentAssetsQuery,
  failEngineering = false,
  flipStars = { on: false }
) {
  const demo = createDemoRuntime();
  const base = demo.fetch;
  const wrapped = async (path: string, init?: RequestInit) => {
    if (flipStars.on && path.includes('view=my_drive')) {
      const page = await (await base(path, init)).json();
      return Response.json({ ...page, data: page.data.map((a: { isStarred: boolean }) => ({ ...a, isStarred: !a.isStarred })) });
    }
    if (failEngineering && path.includes('view=space') && path.includes(ENGINEERING_SPACE)) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            error: { code: 'internal', message: 'Boom.', requestId: 'test-1' },
          }),
          { status: 500, headers: { 'content-type': 'application/json' } }
        )
      );
    }
    return base(path, init);
  };
  demo.fetch = Object.assign(wrapped, {
    reset: base.reset,
    setActingUser: base.setActingUser,
  });
  const runtime = createAppRuntime(
    { mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' },
    demo
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={[]} migrated={[]}>
          {children}
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
  return renderHook(() => useRecentWorkspaceAssets(query), { wrapper });
}

/** Waits until the merge settles and hands back the rows it produced. */
async function settledAssets(
  hook: ReturnType<typeof renderRecent>
): Promise<ReturnType<typeof useRecentWorkspaceAssets>['assets']> {
  await waitFor(() => expect(hook.result.current.isPending).toBe(false));
  return hook.result.current.assets;
}

describe('useRecentWorkspaceAssets', () => {
  it('merges My Drive and every visible Space, newest first, without repeats', async () => {
    const hook = renderRecent({});
    const assets = await settledAssets(hook);
    const titles = assets.map((a) => a.title);
    // One row only My Drive carries, and one only a Space carries.
    expect(titles).toContain('Personal Q1 Leadership Scratchpad');
    expect(titles).toContain('Employee handbook');
    expect(titles).toContain('Q4 Product Launch Plan');
    expect(new Set(assets.map((a) => a.id)).size).toBe(assets.length);
    for (let i = 1; i < assets.length; i += 1) {
      const order = assets[i - 1].updatedAt.localeCompare(assets[i].updatedAt);
      expect(order >= 0).toBe(true);
    }
    expect(hook.result.current.hasPartialError).toBe(false);
  });

  it('keeps the same assets array while no part changed', async () => {
    const hook = renderRecent({});
    await settledAssets(hook);
    const first = hook.result.current.assets;
    hook.rerender();
    expect(hook.result.current.assets).toBe(first);
    hook.rerender();
    expect(hook.result.current.assets).toBe(first);
  });

  it('hands out a new array when a refetch changes any field of a row', async () => {
    const flipStars = { on: false };
    const hook = renderRecent({}, false, flipStars);
    const first = await settledAssets(hook);
    const row = first.find((a) => a.title === 'Personal Q1 Leadership Scratchpad')!;
    flipStars.on = true;
    hook.result.current.refetch();
    await waitFor(() =>
      expect(hook.result.current.assets.find((a) => a.id === row.id)?.isStarred).toBe(!row.isStarred)
    );
    expect(hook.result.current.assets).not.toBe(first);
  });

  it('forwards the search text to every part', async () => {
    const hook = renderRecent({ q: 'Kickoff' });
    const assets = await settledAssets(hook);
    expect(assets.map((a) => a.title)).toEqual(['Q4 Team Kickoff Deck']);
  });

  it('forwards the kind filter to every part', async () => {
    const hook = renderRecent({ kind: ['sheet'] });
    const assets = await settledAssets(hook);
    expect(assets.length).toBeGreaterThan(0);
    expect(assets.every((a) => a.kind === 'sheet')).toBe(true);
    expect(assets.map((a) => a.title)).toContain('2026 budget assumptions');
  });

  it('keeps the other parts when one Space fails, and says so', async () => {
    const hook = renderRecent({}, true);
    const assets = await settledAssets(hook);
    const titles = assets.map((a) => a.title);
    expect(titles).toContain('Personal Q1 Leadership Scratchpad');
    expect(titles).toContain('Employee handbook');
    expect(titles).not.toContain('Platform architecture overview');
    expect(hook.result.current.hasPartialError).toBe(true);
    expect(hook.result.current.error).not.toBeNull();
  });
});
