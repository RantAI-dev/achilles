// What the cached inline URL is keyed on, that the demo door's blob: URL is released, and the retry
// when the re-minted URL is the same string. Each test fails when its part of the key / release is removed.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AssetResponse } from '../../../../api/clients/workspace';
import { workspaceQueryClient } from '../../../../api/queries/workspaceKeys';
import type { FetchLike, Transport, TransportRequest } from '../../../../api/http';
import { RuntimeProvider, useRuntimeActions, type RuntimeHandle } from '../../../../api/RuntimeProvider';
import { FileView } from '../FileView';
import type { MintFileDownload } from '../useAssetDownload';

afterEach(() => {
  cleanup();
  workspaceQueryClient.clear();
});

function pngAsset(id = 'asset-1', versionId = 'version-1'): AssetResponse {
  return {
    id,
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
    currentVersion: { id: versionId, versionNumber: 1, filename: 'photo.png', contentType: 'image/png', sizeBytes: 1000, hasThumbnail: false },
  };
}

const noFetch: FetchLike = () => Promise.reject(new Error('no bytes expected'));

/** A runtime whose every mint is recorded; `urlOf` picks the URL answered for the n-th request. */
function recordingRuntime(requests: TransportRequest[], urlOf: (n: number) => string = (n) => `https://files.test/${n}.png`): RuntimeHandle {
  const transport = (): Transport => ({
    request<T>(req: TransportRequest): Promise<T> {
      requests.push(req);
      const answer = { url: urlOf(requests.length), expiresAt: '2026-01-01T00:05:00.000Z', filename: 'photo.png', contentType: 'image/png', sizeBytes: 1000 };
      return Promise.resolve(answer as unknown as T);
    },
  });
  const unused = transport();
  return { router: { auth: unused, forFeature: () => transport(), external: () => noFetch }, setActingUser: () => {}, resetDemo: () => {} };
}

const mintsOf = (requests: TransportRequest[]) => requests.filter((r) => r.path.includes('/download'));

const view = (runtime: RuntimeHandle, asset: AssetResponse, shareLinkId: string | null) => (
  <RuntimeProvider runtime={runtime}>
    <FileView asset={asset} shareLinkId={shareLinkId} linkEnd={null} onBack={() => {}} />
  </RuntimeProvider>
);

describe('the cached inline URL is keyed on the file, version, link and session', () => {
  it('two files never share an entry', async () => {
    const requests: TransportRequest[] = [];
    const runtime = recordingRuntime(requests);
    render(view(runtime, pngAsset('asset-1'), null)).unmount();
    await waitFor(() => expect(mintsOf(requests)).toHaveLength(1));
    render(view(runtime, pngAsset('asset-2'), null));
    await waitFor(() => expect(mintsOf(requests)).toHaveLength(2));
  });

  it('a link-opened view and a normal view of one file never share an entry', async () => {
    const requests: TransportRequest[] = [];
    const runtime = recordingRuntime(requests);
    render(view(runtime, pngAsset(), null)).unmount();
    await waitFor(() => expect(mintsOf(requests)).toHaveLength(1));
    render(view(runtime, pngAsset(), 'link-1'));
    await waitFor(() => expect(mintsOf(requests)).toHaveLength(2));
    expect(mintsOf(requests)[1]!.path).toBe('/v1/workspace/share-links/download');
  });

  it('a new version of the file mints again', async () => {
    const requests: TransportRequest[] = [];
    const runtime = recordingRuntime(requests);
    render(view(runtime, pngAsset('asset-1', 'version-1'), null)).unmount();
    await waitFor(() => expect(mintsOf(requests)).toHaveLength(1));
    render(view(runtime, pngAsset('asset-1', 'version-2'), null));
    await waitFor(() => expect(mintsOf(requests)).toHaveLength(2));
  });

  it('a session change (epoch) mints again', async () => {
    const requests: TransportRequest[] = [];
    const runtime = recordingRuntime(requests);
    let resetDemo: () => void = () => {};
    const Grab = () => {
      resetDemo = useRuntimeActions().resetDemo;
      return null;
    };
    render(
      <RuntimeProvider runtime={runtime}>
        <Grab />
        <FileView asset={pngAsset()} shareLinkId={null} linkEnd={null} onBack={() => {}} />
      </RuntimeProvider>
    );
    await screen.findByAltText('photo.png');
    act(() => resetDemo());
    await waitFor(() => expect(mintsOf(requests)).toHaveLength(2));
  });
});

describe('the demo door releases its blob: URL', () => {
  const demoMint: MintFileDownload = () =>
    Promise.resolve({ url: 'https://blobs.demo.invalid/demo-downloads/x', expiresAt: '2026-01-01T00:05:00.000Z', filename: 'photo.png', contentType: 'image/png', sizeBytes: 3 });
  const unused: Transport = { request: () => Promise.reject(new Error('unused')) };
  const external: FetchLike = () => Promise.resolve(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
  const runtime = (): RuntimeHandle => ({ router: { auth: unused, forFeature: () => unused, external: () => external }, setActingUser: () => {}, resetDemo: () => {} });

  it('revokes it on unmount, and creates one blob: URL however often the view re-renders', async () => {
    const realCreate = URL.createObjectURL;
    const realRevoke = URL.revokeObjectURL;
    let created = 0;
    const revoked: string[] = [];
    URL.createObjectURL = ((blob: Blob) => {
      created += 1;
      return realCreate(blob);
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = ((url: string) => void revoked.push(url)) as typeof URL.revokeObjectURL;
    try {
      const el = () => (
        <RuntimeProvider runtime={runtime()}>
          <FileView asset={pngAsset()} shareLinkId={null} linkEnd={null} onBack={() => {}} mint={demoMint} />
        </RuntimeProvider>
      );
      const { rerender, unmount } = render(el());
      const src = ((await screen.findByAltText('photo.png')) as HTMLImageElement).src;
      expect(src.startsWith('blob:')).toBe(true);
      for (let i = 0; i < 4; i += 1) rerender(el());
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(created).toBe(1);
      expect(revoked).toHaveLength(0);
      unmount();
      expect(revoked).toEqual([src]);
    } finally {
      URL.createObjectURL = realCreate;
      URL.revokeObjectURL = realRevoke;
    }
  });
});

describe('the one retry on a media error', () => {
  it('ends in the card when the re-mint signs the same URL (a browser fires no second error for an unchanged src)', async () => {
    const requests: TransportRequest[] = [];
    render(view(recordingRuntime(requests, () => 'https://files.test/same.png'), pngAsset(), null));
    fireEvent.error((await screen.findByAltText('photo.png')) as HTMLImageElement);
    await waitFor(() => expect(mintsOf(requests)).toHaveLength(2));
    expect(await screen.findByText(/could not be loaded here/)).toBeTruthy();
  });
});
