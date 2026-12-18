// The file view on the demo door: a demo presigned URL (blobs.demo.invalid) cannot be loaded by an
// element, so the image, video and audio previews load it in process and show a blob: URL.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import type { AssetResponse } from '../../../../api/clients/workspace';
import { demoRuntime } from '../../../../api/demoRuntime';
import { workspaceQueryClient } from '../../../../api/queries/workspaceKeys';
import { FileView } from '../FileView';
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
});
