import { describe, expect, it } from 'bun:test';
import { createDemoFetch } from '../../../demo/transport';
import { createFetchTransport } from '../../http';
import type { ApiError } from '../../errors';
import {
  createAsset,
  getAsset,
  listAssetsPage,
  listSpaces,
  starAsset,
  unstarAsset,
  type AssetResponse,
} from '../workspace';

// The demo door serves the real /v1/workspace routes; these tests check the client against them.
function demoTransport() {
  const fetch = createDemoFetch({ capabilities: ['workspace'] });
  return createFetchTransport({ fetch, baseUrl: '' });
}

async function starredIds(t: ReturnType<typeof demoTransport>): Promise<string[]> {
  const page = await listAssetsPage(t, { view: 'starred' }, null, 100);
  return page.data.map((a) => a.id);
}

describe('workspace clients against the demo door', () => {
  it('lists Spaces for the default persona', async () => {
    const spaces = await listSpaces(demoTransport());

    expect(spaces.length).toBeGreaterThan(0);
    expect(new Set(spaces.map((s) => s.id)).size).toBe(spaces.length);
  });

  it('walks every asset page by cursor, to the same rows as one large page', async () => {
    const t = demoTransport();
    // The seed's My Drive is too short to need a second page, so this test adds its own rows.
    for (const title of ['Page check A', 'Page check B', 'Page check C']) {
      await createAsset(t, { kind: 'base', title });
    }
    const query = { view: 'my_drive' as const, sort: 'title' };
    const whole = await listAssetsPage(t, query, null, 100);

    const paged: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await listAssetsPage(t, query, cursor, 2);
      paged.push(...page.data.map((a) => a.id));
      cursor = page.nextCursor ?? null;
      pages += 1;
    } while (cursor !== null);

    expect(pages).toBeGreaterThan(1);
    expect(paged).toEqual(whole.data.map((a) => a.id));
  });

  it('stars and unstars an asset, reflected in the starred view', async () => {
    const t = demoTransport();
    const created: AssetResponse = await createAsset(t, { kind: 'base', title: 'Client star check' });

    await starAsset(t, created.id);
    expect(await starredIds(t)).toContain(created.id);
    expect((await getAsset(t, created.id)).isStarred).toBe(true);

    await unstarAsset(t, created.id);
    expect(await starredIds(t)).not.toContain(created.id);
  });

  it('rejects an unknown asset with its status and code', async () => {
    const t = demoTransport();

    const error = await getAsset(t, '00000000-0000-4000-8000-000000000000').then(
      () => null,
      (err: ApiError) => err,
    );

    expect(error?.status).toBe(404);
    expect(error?.code).toBe('not_found');
  });
});
