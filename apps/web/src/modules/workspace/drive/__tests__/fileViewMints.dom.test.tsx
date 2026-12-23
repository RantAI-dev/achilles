// How often the file view mints an inline URL. The router hands out a new transport object on
// every call, as the real one does, so the view must not re-mint when it re-renders, and a reopen
// of the same file within the cache window mints nothing.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import type { AssetResponse } from '../../../../api/clients/workspace';
import { workspaceQueryClient } from '../../../../api/queries/workspaceKeys';
import type { FetchLike, Transport, TransportRequest } from '../../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../../api/RuntimeProvider';
import { FileView } from '../FileView';

afterEach(() => {
  cleanup();
  workspaceQueryClient.clear();
});

function pngAsset(): AssetResponse {
  return {
    id: 'asset-1',
    kind: 'file',
    title: 'photo.png',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    isStarred: false,
    owner: { id: 'user-1', displayName: 'Alex' },
    space: null,
    aiExcluded: false,
    spaceScope: 'my_drive',
    access: { role: 'owner', canShare: true, canMove: true, canRename: true, canDuplicate: true },
    currentVersion: {
      id: 'version-1',
      versionNumber: 1,
      filename: 'photo.png',
      contentType: 'image/png',
      sizeBytes: 1000,
      hasThumbnail: false,
    },
  };
}

const noFetch: FetchLike = () => Promise.reject(new Error('no bytes expected'));

/** A runtime whose router builds a new transport object on every call, and records each request. */
function countingRuntime(requests: TransportRequest[]): RuntimeHandle {
  const transport = (): Transport => ({
    request<T>(req: TransportRequest): Promise<T> {
      requests.push(req);
      const answer = {
        url: `https://files.test/${requests.length}.png`,
        // A live link: an expired one is not reused from the cache.
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        filename: 'photo.png',
        contentType: 'image/png',
        sizeBytes: 1000,
      };
      return Promise.resolve(answer as unknown as T);
    },
  });
  const unused = transport();
  return {
    router: { auth: unused, forFeature: () => transport(), external: () => noFetch },
    setActingUser: () => {},
    resetDemo: () => {},
  };
}

const view = (runtime: RuntimeHandle) => (
  <RuntimeProvider runtime={runtime}>
    <FileView asset={pngAsset()} shareLinkId={null} linkEnd={null} onBack={() => {}} />
  </RuntimeProvider>
);

const mintsOf = (requests: TransportRequest[]) => requests.filter((r) => r.path.includes('/download'));

describe('FileView inline mints', () => {
  it('re-rendering with a new transport each time mints the file once', async () => {
    const requests: TransportRequest[] = [];
    const { rerender } = render(view(countingRuntime(requests)));
    await screen.findByAltText('photo.png');
    for (let i = 0; i < 4; i += 1) rerender(view(countingRuntime(requests)));
    expect(mintsOf(requests)).toHaveLength(1);
  });

  it('unmounting and reopening the same file within the cache window mints nothing more', async () => {
    const requests: TransportRequest[] = [];
    const runtime = countingRuntime(requests);
    const first = render(view(runtime));
    await screen.findByAltText('photo.png');
    first.unmount();
    render(view(runtime));
    await screen.findByAltText('photo.png');
    expect(mintsOf(requests)).toHaveLength(1);
  });
});
