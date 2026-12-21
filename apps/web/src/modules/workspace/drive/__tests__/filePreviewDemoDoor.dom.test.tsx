// The file view on the demo door: a demo presigned URL (blobs.demo.invalid) cannot be loaded by an
// element, so the image, video and audio previews load it in process and show a blob: URL.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import type { AssetResponse } from '../../../../api/clients/workspace';
import type { FetchLike, Transport } from '../../../../api/http';
import { demoRuntime } from '../../../../api/demoRuntime';
import { RuntimeProvider, type RuntimeHandle } from '../../../../api/RuntimeProvider';
import { workspaceQueryClient } from '../../../../api/queries/workspaceKeys';
import { FileView } from '../FileView';
import type { MintFileDownload } from '../useAssetDownload';
import { ALEX_ID, resetDemo } from './demoDriveHarness';

afterEach(() => {
  cleanup();
  resetDemo();
  workspaceQueryClient.clear();
});

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Uploads one file as Alex on the demo door and attaches it; the attached asset is what the view reads. */
async function attachedAsset(filename: string, contentType: string, bytes: Uint8Array): Promise<AssetResponse> {
  demoRuntime!.fetch.setActingUser(ALEX_ID);
  const headers = { 'content-type': 'application/json' };
  const init = await demoRuntime!.fetch('/v1/workspace/uploads', {
    method: 'POST',
    headers,
    body: JSON.stringify({ filename, contentType, sizeBytes: bytes.byteLength, sha256: await sha256Hex(bytes) }),
  });
  expect(init.status).toBe(201);
  const created = (await init.json()) as {
    blob: { id: string };
    upload: { url: string; headers: { name: string; value: string }[] };
  };
  const putHeaders: Record<string, string> = {};
  for (const h of created.upload.headers) putHeaders[h.name] = h.value;
  expect((await demoRuntime!.fetch(created.upload.url, { method: 'PUT', headers: putHeaders, body: bytes })).status).toBe(200);
  expect(
    (await demoRuntime!.fetch(`/v1/blobs/${created.blob.id}/complete`, { method: 'POST', headers, body: '{}' })).status
  ).toBe(200);
  const attached = await demoRuntime!.fetch('/v1/workspace/files', {
    method: 'POST',
    headers,
    body: JSON.stringify({ blobId: created.blob.id }),
  });
  expect(attached.status).toBe(201);
  return (await attached.json()) as AssetResponse;
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]);
const MP3 = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);

describe('file previews on the demo door', () => {
  it('an image is shown from a blob: URL, not the demo URL', async () => {
    const asset = await attachedAsset('photo.png', 'image/png', PNG);
    render(<FileView asset={asset} shareLinkId={null} linkEnd={null} onBack={() => {}} />);
    const img = (await screen.findByAltText('photo.png')) as HTMLImageElement;
    expect(img.src.startsWith('blob:')).toBe(true);
  });

  it('audio is played from a blob: URL, not the demo URL', async () => {
    const asset = await attachedAsset('song.mp3', 'audio/mpeg', MP3);
    render(<FileView asset={asset} shareLinkId={null} linkEnd={null} onBack={() => {}} />);
    const audio = (await screen.findByLabelText('song.mp3')) as HTMLAudioElement;
    expect(audio.tagName).toBe('AUDIO');
    expect(audio.src.startsWith('blob:')).toBe(true);
  });

  it('leaving the view aborts the in-flight fetch of a demo image', async () => {
    const asset = {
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
      currentVersion: { id: 'version-1', versionNumber: 1, filename: 'photo.png', contentType: 'image/png', sizeBytes: 16, hasThumbnail: false },
    } as AssetResponse;
    const mint: MintFileDownload = () =>
      Promise.resolve({ url: 'https://blobs.demo.invalid/demo-downloads/photo', expiresAt: '2026-01-01T00:05:00.000Z', filename: 'photo.png', contentType: 'image/png', sizeBytes: 16 });
    let seenSignal: AbortSignal | undefined;
    const external: FetchLike = (_url, init) => {
      seenSignal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    };
    const unused: Transport = { request: () => Promise.reject(new Error('unused')) };
    const runtime: RuntimeHandle = {
      router: { auth: unused, forFeature: () => unused, external: () => external },
      setActingUser: () => {},
      resetDemo: () => {},
    };
    const { unmount } = render(
      <RuntimeProvider runtime={runtime}>
        <FileView asset={asset} shareLinkId={null} linkEnd={null} onBack={() => {}} mint={mint} />
      </RuntimeProvider>
    );
    await waitFor(() => expect(seenSignal).toBeTruthy());
    expect(seenSignal!.aborted).toBe(false);
    unmount();
    expect(seenSignal!.aborted).toBe(true);
  });
});
