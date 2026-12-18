// A Drive file opened through a share link by a second signed-in user: the file view shows
// its name, size and preview, and every read (preview and Download) goes through
// POST /v1/workspace/share-links/download by link id, because the asset download route
// refuses a viewer the link alone authorised.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { demoRuntime } from '../../../../api/demoRuntime';
import { workspaceQueryClient } from '../../../../api/queries/workspaceKeys';
import { resetShareLinkSession } from '../../shareLinkOpened';
import { ALEX_ID, JORDAN_ID, resetDemo, type RecordedRequest } from './demoDriveHarness';
import { grantJordan, mountShareLink } from './shareLinkOpenHarness';

// A download is an anchor click. Here a click would navigate the test page to its blob: URL, and the
// next test's share-link route would be lost, so the click is recorded instead of performed.
const realAnchorClick = HTMLAnchorElement.prototype.click;
let anchorClicks: { href: string; download: string }[] = [];

beforeEach(() => {
  anchorClicks = [];
  HTMLAnchorElement.prototype.click = function recordAnchorClick(this: HTMLAnchorElement) {
    anchorClicks.push({ href: this.href, download: this.download });
  };
});

afterEach(() => {
  cleanup();
  resetDemo();
  resetShareLinkSession();
  workspaceQueryClient.clear();
  HTMLAnchorElement.prototype.click = realAnchorClick;
});

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Uploads one text file as Alex on the demo door and links it for viewers. */
async function linkedTextFile(payload: string) {
  demoRuntime!.fetch.setActingUser(ALEX_ID);
  const bytes = new TextEncoder().encode(payload);
  const headers = { 'content-type': 'application/json' };
  const init = await demoRuntime!.fetch('/v1/workspace/uploads', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      filename: 'linked-note.txt',
      contentType: 'text/plain',
      sizeBytes: bytes.byteLength,
      sha256: await sha256Hex(bytes),
    }),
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
  const asset = (await attached.json()) as { id: string };
  const linked = await demoRuntime!.fetch(`/v1/workspace/assets/${asset.id}/share-links`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ role: 'viewer' }),
  });
  expect(linked.status).toBe(201);
  const link = (await linked.json()) as { id: string; token: string };
  return { assetId: asset.id, linkId: link.id, token: link.token, sizeBytes: bytes.byteLength };
}

describe('a file opened through a share link', () => {
  it('shows name, size and text preview, reading through the share-link download by link id', async () => {
    const payload = 'hello from the link\nsecond line';
    const { linkId, token, sizeBytes } = await linkedTextFile(payload);
    const recorded: RecordedRequest[] = [];
    mountShareLink(JORDAN_ID, token, recorded);

    expect(await screen.findByRole('heading', { level: 1, name: 'linked-note.txt' })).toBeTruthy();
    // The whole meta line: the sidebar's storage bar shows the same byte count.
    expect(screen.getByText(`${sizeBytes} B · text/plain`)).toBeTruthy();
    const pre = await screen.findByText((_, el) => el?.tagName === 'PRE' && el.textContent === payload);
    expect(pre).toBeTruthy();

    const linkDownloads = () =>
      recorded.filter((r) => r.method === 'POST' && r.path === '/v1/workspace/share-links/download');
    await waitFor(() => expect(linkDownloads().length).toBeGreaterThan(0));
    // The text preview shares the file's cached inline URL; the server signs text as an attachment anyway.
    expect(linkDownloads()[0]!.body).toEqual({ linkId, variant: 'file', disposition: 'inline' });
    expect(recorded.some((r) => r.path.includes('/download') && r.path.includes('/assets/'))).toBe(false);

    const before = linkDownloads().length;
    await userEvent.click(screen.getAllByRole('button', { name: 'Download' })[0]!);
    await waitFor(() => expect(linkDownloads().length).toBeGreaterThan(before));
    await waitFor(() => expect(anchorClicks).toHaveLength(1));
    expect(anchorClicks[0]!.download).toBe('linked-note.txt');
    expect(anchorClicks[0]!.href.startsWith('blob:')).toBe(true);
    expect(recorded.some((r) => r.path.includes('/download') && r.path.includes('/assets/'))).toBe(false);
  });

  it('a member with normal access who opened the link mints once, through the asset route', async () => {
    const { assetId, token } = await linkedTextFile('member text');
    await grantJordan(assetId, 'viewer');
    const recorded: RecordedRequest[] = [];
    mountShareLink(JORDAN_ID, token, recorded);

    expect(await screen.findByText((_, el) => el?.tagName === 'PRE' && el.textContent === 'member text')).toBeTruthy();
    const assetMints = recorded.filter((r) => r.method === 'GET' && r.path.startsWith(`/v1/workspace/assets/${assetId}/download`));
    expect(assetMints).toHaveLength(1);
    expect(recorded.filter((r) => r.path === '/v1/workspace/share-links/download')).toHaveLength(0);
  });
});
