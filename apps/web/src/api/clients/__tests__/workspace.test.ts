import { describe, expect, it } from 'bun:test';
import type { Transport, TransportRequest } from '../../http';
import {
  assetListPath,
  emptyTrash,
  getWorkspaceStorage,
  listAssetsPage,
  listSpaces,
  purgeAsset,
  removeSpaceMember,
  restoreAsset,
  setSpaceMember,
  starAsset,
  trashAsset,
  unstarAsset,
} from '../workspace';

/** A transport that records every request and answers from a queue of responses. */
function recordingTransport(responses: unknown[]) {
  const requests: TransportRequest[] = [];
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      requests.push(req);
      return responses.shift() as T;
    },
  };
  return { transport, requests };
}

describe('workspace clients', () => {
  it('pages the Space list through nextCursor at the 100-row cap', async () => {
    const { transport, requests } = recordingTransport([
      { data: [{ id: 'a' }], nextCursor: 'c1' },
      { data: [{ id: 'b' }], nextCursor: null },
    ]);

    const spaces = await listSpaces(transport);

    expect(spaces.map((s) => s.id)).toEqual(['a', 'b']);
    expect(requests.map((r) => r.path)).toEqual([
      '/v1/workspace/spaces?limit=100',
      '/v1/workspace/spaces?limit=100&cursor=c1',
    ]);
  });

  it('builds the asset query from its filters and puts the cursor last', () => {
    expect(
      assetListPath(
        { view: 'space', spaceId: 'sp-1', q: 'plan', kind: ['doc', 'sheet'], sort: '-title' },
        50,
        'abc',
      ),
    ).toBe('/v1/workspace/assets?view=space&limit=50&spaceId=sp-1&q=plan&kind=doc%2Csheet&sort=-title&cursor=abc');
  });

  it('leaves out empty filters and the cursor on the first page', () => {
    expect(assetListPath({ view: 'my_drive', kind: [] }, 50, null)).toBe(
      '/v1/workspace/assets?view=my_drive&limit=50',
    );
  });

  it('sends the cursor with the asset page request', async () => {
    const { transport, requests } = recordingTransport([{ data: [], nextCursor: null }]);

    await listAssetsPage(transport, { view: 'starred' }, 'cur', 20);

    expect(requests[0]?.path).toBe('/v1/workspace/assets?view=starred&limit=20&cursor=cur');
  });

  it('percent-encodes ids in star paths', async () => {
    const { transport, requests } = recordingTransport([undefined, undefined]);

    await starAsset(transport, 'a/b');
    await unstarAsset(transport, 'a/b');

    expect(requests).toEqual([
      { method: 'PUT', path: '/v1/workspace/assets/a%2Fb/star' },
      { method: 'DELETE', path: '/v1/workspace/assets/a%2Fb/star' },
    ]);
  });

  it('sends trash, restore and purge to their asset paths', async () => {
    const { transport, requests } = recordingTransport([{ id: 'a' }, { id: 'a' }, undefined]);

    await trashAsset(transport, 'a');
    await restoreAsset(transport, 'a');
    await purgeAsset(transport, 'a');

    expect(requests).toEqual([
      { method: 'POST', path: '/v1/workspace/assets/a/trash' },
      { method: 'POST', path: '/v1/workspace/assets/a/restore' },
      { method: 'DELETE', path: '/v1/workspace/assets/a' },
    ]);
  });

  it('empties Trash and reads the storage figures at their routes', async () => {
    const { transport, requests } = recordingTransport([
      { purgedCount: 2, skippedHeldCount: 0, failedCount: 0, hasMore: false },
      { usedBytes: 3, activeBytes: 3, trashBytes: 0, limitBytes: 100 },
    ]);

    expect(await emptyTrash(transport)).toEqual({ purgedCount: 2, skippedHeldCount: 0, failedCount: 0, hasMore: false });
    expect(await getWorkspaceStorage(transport)).toEqual({ usedBytes: 3, activeBytes: 3, trashBytes: 0, limitBytes: 100 });
    expect(requests).toEqual([
      { method: 'POST', path: '/v1/workspace/trash/empty' },
      { method: 'GET', path: '/v1/workspace/storage' },
    ]);
  });

  it('lists the Trash view like any other view', () => {
    expect(assetListPath({ view: 'trash' }, 50, null)).toBe('/v1/workspace/assets?view=trash&limit=50');
  });

  it('sends the member role as the body and removes by user id', async () => {
    const { transport, requests } = recordingTransport([
      { userId: 'u1', displayName: 'U', role: 'manager' },
      undefined,
    ]);

    await setSpaceMember(transport, 'sp-1', 'u1', { role: 'manager' });
    await removeSpaceMember(transport, 'sp-1', 'u1');

    expect(requests).toEqual([
      { method: 'PUT', path: '/v1/workspace/spaces/sp-1/members/u1', body: { role: 'manager' } },
      { method: 'DELETE', path: '/v1/workspace/spaces/sp-1/members/u1' },
    ]);
  });
});
