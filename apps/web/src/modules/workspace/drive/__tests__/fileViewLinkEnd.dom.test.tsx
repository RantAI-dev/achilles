// The file view's link-end line: it belongs to the link that ended, so it leaves with that link or
// with the file. Also the text preview's error body (never shown as the file), the end reported by
// Download, and the two distinct Download names.
import { afterEach, describe, expect, it } from 'bun:test';
import { expectAbsent } from '../../../../test/expectAbsent';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { AssetResponse } from '../../../../api/clients/workspace';
import { ApiError } from '../../../../api/errors';
import type { FetchLike, Transport } from '../../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../../api/RuntimeProvider';
import { workspaceQueryClient } from '../../../../api/queries/workspaceKeys';
import { FileView } from '../FileView';
import type { MintFileDownload } from '../useAssetDownload';

afterEach(() => {
  cleanup();
  workspaceQueryClient.clear();
});

const LINK_ENDED = 'This share link has expired. Ask the person who sent it for a new link.';

function fileAsset(id: string, filename: string, contentType: string): AssetResponse {
  return {
    id,
    kind: 'file',
    title: filename,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    isStarred: false,
    owner: { id: 'user-1', displayName: 'Alex' },
    space: null,
    aiExcluded: false,
    spaceScope: 'my_drive',
    access: { role: 'owner', canShare: true, canMove: true, canRename: true, canDuplicate: true },
    currentVersion: { id: `${id}-v1`, versionNumber: 1, filename, contentType, sizeBytes: 100, hasThumbnail: false },
  };
}

const unusedTransport: Transport = { request: () => Promise.reject(new Error('unused')) };
function runtimeWith(external: FetchLike): RuntimeHandle {
  return {
    router: { auth: unusedTransport, forFeature: () => unusedTransport, external: () => external },
    setActingUser: () => {},
    resetDemo: () => {},
  };
}

const answer = (disposition: string) => ({
  url: `https://files.test/${disposition}`,
  expiresAt: '2026-01-01T00:05:00.000Z',
  filename: 'notes.txt',
  contentType: 'text/plain',
  sizeBytes: 100,
});

const expired = () => new ApiError({ status: 404, code: 'share_link_expired', message: LINK_ENDED });

/** A minter whose link has ended while `ended.value` is true, and that answers again once it is false. */
function minterFor(ended: { value: boolean }): MintFileDownload {
  return (disposition) => (ended.value ? Promise.reject(expired()) : Promise.resolve(answer(disposition)));
}

const view = (asset: AssetResponse, shareLinkId: string | null, mint: MintFileDownload, runtime = runtimeWith(() => Promise.reject(new Error('no bytes')))) => (
  <RuntimeProvider runtime={runtime}>
    <FileView key={asset.id} asset={asset} shareLinkId={shareLinkId} linkEnd={null} onBack={() => {}} mint={mint} />
  </RuntimeProvider>
);

describe('FileView link-end line', () => {
  it('leaves once the normal read answers the same file (no link any more)', async () => {
    const ended = { value: true };
    const asset = fileAsset('asset-1', 'notes.txt', 'text/plain');
    const { rerender } = render(view(asset, 'link-1', minterFor(ended)));
    expect(await screen.findByText(LINK_ENDED)).toBeTruthy();

    ended.value = false;
    rerender(view(asset, null, minterFor(ended)));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expectAbsent(screen.queryByText(LINK_ENDED));
  });

  it('does not carry over to another file opened directly', async () => {
    const ended = { value: true };
    const { rerender } = render(view(fileAsset('asset-1', 'notes.txt', 'text/plain'), 'link-1', minterFor(ended)));
    expect(await screen.findByText(LINK_ENDED)).toBeTruthy();

    ended.value = false;
    rerender(view(fileAsset('asset-2', 'other.txt', 'text/plain'), null, minterFor(ended)));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expectAbsent(screen.queryByText(LINK_ENDED));
  });

  it('a text preview whose link ended reports the end', async () => {
    const ended = { value: true };
    render(view(fileAsset('asset-1', 'notes.txt', 'text/plain'), 'link-1', minterFor(ended)));
    expect(await screen.findByText(LINK_ENDED)).toBeTruthy();
  });

  it('Download after the link ended reports the end', async () => {
    const mint: MintFileDownload = (disposition) =>
      disposition === 'attachment' ? Promise.reject(expired()) : Promise.resolve(answer(disposition));
    render(view(fileAsset('asset-1', 'notes.txt', 'text/plain'), 'link-1', mint, runtimeWith(() => new Promise(() => {}))));
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(await screen.findByText(LINK_ENDED)).toBeTruthy();
  });
});

describe('FileView text preview and Download names', () => {
  it('shows the error for a refused text read, never the error body as the file', async () => {
    const mint: MintFileDownload = (disposition) => Promise.resolve(answer(disposition));
    const external: FetchLike = () => Promise.resolve(new Response('<Error>AccessDenied</Error>', { status: 403 }));
    render(view(fileAsset('asset-1', 'notes.txt', 'text/plain'), null, mint, runtimeWith(external)));
    expect(await screen.findByText(/could not be loaded here/)).toBeTruthy();
    expectAbsent(screen.queryByText(/AccessDenied/));
  });

  it('a download-only card names its button apart from the header Download', async () => {
    const mint: MintFileDownload = (disposition) => Promise.resolve(answer(disposition));
    render(
      view(
        fileAsset('asset-1', 'report.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
        null,
        mint
      )
    );
    expect(await screen.findByText(/Office file has no preview here/)).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Download' })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Download file' })).toBeTruthy();
  });
});
