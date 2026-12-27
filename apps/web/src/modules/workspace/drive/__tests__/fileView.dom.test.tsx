// The opened Drive file view: header name and size, previews by type (image re-mint, escaped
// text with abort, Office card, media elements), the share-link download for a link-opened
// file, and the link-end line when the link has ended. The minter and the byte fetch are
// injected; the shell-level share-link cases live in shareLinkOpen*.dom.test.tsx.
import { afterEach, describe, expect, it, beforeEach } from 'bun:test';
import { expectAbsent } from '../../../../test/expectAbsent';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { API_ONLY } from '../../../../auth/__tests__/fakeServer';
import { AccessProvider } from '../../../../api/AccessProvider';
import type { AssetResponse } from '../../../../api/clients/workspace';
import { ApiError } from '../../../../api/errors';
import type { FetchLike, Transport, TransportRequest } from '../../../../api/http';
import { useWorkspaceAsset } from '../../../../api/queries/useWorkspaceAssets';
import { RuntimeProvider, type RuntimeHandle } from '../../../../api/RuntimeProvider';
import { workspaceKeys, workspaceQueryClient } from '../../../../api/queries/workspaceKeys';
import { FileView } from '../FileView';
import { useAssetDownload, type MintFileDownload } from '../useAssetDownload';

type CurrentVersion = NonNullable<AssetResponse['currentVersion']>;

function fileAsset(version: Partial<CurrentVersion> = {}): AssetResponse {
  return {
    id: 'asset-1',
    kind: 'file',
    title: 'notes.txt',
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
      filename: 'notes.txt',
      contentType: 'text/plain',
      sizeBytes: 2048,
      hasThumbnail: false,
      ...version,
    },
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

const noFetch: FetchLike = () => Promise.reject(new Error('no bytes expected'));

function mount(asset: AssetResponse, mint: MintFileDownload, external: FetchLike = noFetch, shareLinkId: string | null = null) {
  return render(
    <RuntimeProvider runtime={runtimeWith(external)}>
      <FileView asset={asset} shareLinkId={shareLinkId} linkEnd={null} onBack={() => {}} mint={mint} />
    </RuntimeProvider>
  );
}

const downloadAnswer = (url: string, filename: string) =>
  ({ url, expiresAt: '2026-01-01T00:05:00.000Z', filename, contentType: 'text/plain', sizeBytes: 2048 });

// The fallback query client is shared by every test in the file; a cached inline URL must not carry over.
afterEach(() => {
  cleanup();
  workspaceQueryClient.clear();
});

describe('FileView header', () => {
  it('shows the title of the Drive list, human size and type, with Download and Back to Drive', async () => {
    const mint: MintFileDownload = (disposition) =>
      Promise.resolve(downloadAnswer(`https://files.test/${disposition}`, 'notes.txt'));
    const asset = fileAsset({ filename: 'Quarterly notes.txt', sizeBytes: 2048 });
    mount(asset, mint, noFetch);
    // The text preview mints attachment, then the injected fetch refuses, leaving the header.
    expect(await screen.findByRole('heading', { level: 1, name: 'notes.txt' })).toBeTruthy();
    expect(screen.getByText(/2 KB/)).toBeTruthy();
    expect(screen.getByText(/text\/plain/)).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Download' }).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Back to Drive' })).toBeTruthy();
  });
});

describe('FileView image preview', () => {
  it('re-mints once on error, then falls back to the download-only card', async () => {
    const calls: string[] = [];
    const mint: MintFileDownload = (disposition) => {
      calls.push(disposition);
      return Promise.resolve(downloadAnswer(`https://files.test/img-${calls.length}.png`, 'photo.png'));
    };
    const asset = fileAsset({ filename: 'photo.png', contentType: 'image/png', sizeBytes: 1000 });
    mount(asset, mint);
    const img = (await screen.findByAltText('photo.png')) as HTMLImageElement;
    expect(img.src).toContain('img-1.png');
    expect(calls).toEqual(['inline']);

    fireEvent.error(img);
    await waitFor(() => expect((screen.getByAltText('photo.png') as HTMLImageElement).src).toContain('img-2.png'));
    expect(calls).toEqual(['inline', 'inline']);

    fireEvent.error(screen.getByAltText('photo.png'));
    expect(await screen.findByText(/could not be loaded here/)).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Download' }).length).toBeGreaterThan(0);
    expect(calls).toEqual(['inline', 'inline']);
  });

  it('shows the link-end line when the share-link mint says the link expired', async () => {
    const mint: MintFileDownload = () =>
      Promise.reject(
        new ApiError({ status: 404, code: 'share_link_expired', message: 'This share link has expired. Ask the person who sent it for a new link.' })
      );
    const asset = fileAsset({ filename: 'photo.png', contentType: 'image/png' });
    mount(asset, mint, noFetch, 'link-1');
    expect(
      await screen.findByText('This share link has expired. Ask the person who sent it for a new link.')
    ).toBeTruthy();
    expectAbsent(screen.queryByAltText('photo.png'));
  });
});

describe('FileView media previews', () => {
  it('renders video and audio elements from an inline mint', async () => {
    const mint: MintFileDownload = (disposition) =>
      Promise.resolve(downloadAnswer(`https://files.test/media-${disposition}`, 'media'));
    mount(fileAsset({ filename: 'clip.mp4', contentType: 'video/mp4' }), mint);
    const video = await screen.findByLabelText('clip.mp4');
    expect(video.tagName).toBe('VIDEO');
    expect((video as HTMLVideoElement).src).toContain('media-inline');
    cleanup();

    mount(fileAsset({ filename: 'song.mp3', contentType: 'audio/mpeg' }), mint);
    const audio = await screen.findByLabelText('song.mp3');
    expect(audio.tagName).toBe('AUDIO');
    expect((audio as HTMLAudioElement).src).toContain('media-inline');
  });
});

describe('FileView text preview', () => {
  it('escapes markup as text', async () => {
    const payload = '<script>alert("x")</script>\nplain & <b>bold</b>';
    const mint: MintFileDownload = () => Promise.resolve(downloadAnswer('https://files.test/notes.txt', 'notes.txt'));
    const external: FetchLike = () => Promise.resolve(new Response(payload, { status: 200 }));
    const { container } = mount(fileAsset(), mint, external);
    const pre = await screen.findByText((_, el) => el?.tagName === 'PRE' && el.textContent === payload);
    expect(pre.textContent).toBe(payload);
    expectAbsent(container.querySelector('script'));
    expectAbsent(container.querySelector('b'));
  });

  it('aborts the byte fetch on unmount', async () => {
    const mint: MintFileDownload = () => Promise.resolve(downloadAnswer('https://files.test/notes.txt', 'notes.txt'));
    let seenSignal: AbortSignal | undefined;
    const external: FetchLike = (_url, init) => {
      seenSignal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    };
    const { unmount } = mount(fileAsset(), mint, external);
    await waitFor(() => expect(seenSignal).toBeTruthy());
    expect(seenSignal!.aborted).toBe(false);
    unmount();
    expect(seenSignal!.aborted).toBe(true);
  });
});

describe('FileView Office and download-only cards', () => {
  it('an Office file gets a Download card and no Import action', async () => {
    const mint: MintFileDownload = () => Promise.reject(new Error('no mint expected'));
    mount(
      fileAsset({
        filename: 'report.docx',
        contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      }),
      mint
    );
    expect(await screen.findByText(/Office file has no preview here/)).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Download' }).length).toBeGreaterThan(0);
    expectAbsent(screen.queryByText(/Import/));
  });

  it('an oversized text file is download-only saying why, and so is a PDF over 25 MiB', async () => {
    const mint: MintFileDownload = () => Promise.reject(new Error('no mint expected'));
    mount(fileAsset({ filename: 'big.txt', contentType: 'text/plain', sizeBytes: 3 * 1024 * 1024 }), mint);
    expect(await screen.findByText(/too large to preview here/)).toBeTruthy();
    cleanup();

    mount(fileAsset({ filename: 'slides.pdf', contentType: 'application/pdf', sizeBytes: 26 * 1024 * 1024 }), mint);
    expect(await screen.findByText(/too large to preview here/)).toBeTruthy();
  });
});

// A refused mint may mean the access behind the open file was lost: the file's own read is
// invalidated so it decides. The fallback client holds the primed read in these mounts.
const refused403 = () =>
  new ApiError({ status: 403, code: 'permission_denied', message: 'You do not have access to this file.' });
const server500 = () => new ApiError({ status: 500, code: 'internal', message: 'Something went wrong on our side.' });

function primeAssetRead(assetId = 'asset-1'): void {
  workspaceQueryClient.setQueryData(workspaceKeys.asset(0, assetId), fileAsset());
}

function assetReadInvalidated(assetId = 'asset-1'): boolean {
  return workspaceQueryClient.getQueryState(workspaceKeys.asset(0, assetId))?.isInvalidated === true;
}

const imageAsset = () => fileAsset({ filename: 'photo.png', contentType: 'image/png', sizeBytes: 1000 });

describe('a refused mint re-reads the open file', () => {
  it('an inline mint answering 403 invalidates the file read', async () => {
    primeAssetRead();
    const mint: MintFileDownload = () => Promise.reject(refused403());
    mount(imageAsset(), mint);
    expect(await screen.findByText(/could not be loaded here/)).toBeTruthy();
    await waitFor(() => expect(assetReadInvalidated()).toBe(true));
  });

  it('an inline mint answering 500 does not invalidate the file read', async () => {
    primeAssetRead();
    const mint: MintFileDownload = () => Promise.reject(server500());
    mount(imageAsset(), mint);
    expect(await screen.findByText(/could not be loaded here/)).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(assetReadInvalidated()).toBe(false);
  });

  it('a refused re-mint after the image element errors invalidates the file read', async () => {
    primeAssetRead();
    let calls = 0;
    const mint: MintFileDownload = () => {
      calls += 1;
      return calls === 1
        ? Promise.resolve(downloadAnswer('https://files.test/img-1.png', 'photo.png'))
        : Promise.reject(refused403());
    };
    mount(imageAsset(), mint);
    fireEvent.error(await screen.findByAltText('photo.png'));
    await waitFor(() => expect(assetReadInvalidated()).toBe(true));
    expect(calls).toBe(2);
  });

  it('the Download button answering 403 invalidates the file read', async () => {
    primeAssetRead();
    const mint: MintFileDownload = (disposition) =>
      disposition === 'attachment'
        ? Promise.reject(refused403())
        : Promise.resolve(downloadAnswer('https://files.test/img-1.png', 'photo.png'));
    mount(imageAsset(), mint);
    await screen.findByAltText('photo.png');
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(assetReadInvalidated()).toBe(true));
  });

  it('the Download button answering 500 does not invalidate the file read', async () => {
    primeAssetRead();
    let attachmentAsked = false;
    const mint: MintFileDownload = (disposition) => {
      if (disposition !== 'attachment') {
        return Promise.resolve(downloadAnswer('https://files.test/img-1.png', 'photo.png'));
      }
      attachmentAsked = true;
      return Promise.reject(server500());
    };
    mount(imageAsset(), mint);
    await screen.findByAltText('photo.png');
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(attachmentAsked).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(assetReadInvalidated()).toBe(false);
  });
});

describe('a Download the store would show', () => {
  const realClick = HTMLAnchorElement.prototype.click;
  let clicked: { href: string; target: string }[] = [];
  beforeEach(() => {
    clicked = [];
    HTMLAnchorElement.prototype.click = function record(this: HTMLAnchorElement) {
      clicked.push({ href: this.href, target: this.target });
    };
  });
  afterEach(() => {
    HTMLAnchorElement.prototype.click = realClick;
  });

  const link = 'https://files.test/img-1.png';
  const opened = [{ href: link, target: '_blank' }];

  it('leaves the page where it is from the file view', async () => {
    const mint: MintFileDownload = () => Promise.resolve(downloadAnswer(link, 'photo.png'));
    mount(imageAsset(), mint);
    await screen.findByAltText('photo.png');
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(clicked).toEqual(opened));
  });

  it('leaves the page where it is from the list', async () => {
    const answering: Transport = { request: <T,>() => Promise.resolve(downloadAnswer(link, 'photo.png') as T) };
    const runtime: RuntimeHandle = {
      router: { auth: answering, forFeature: () => answering, external: () => noFetch },
      setActingUser: () => {},
      resetDemo: () => {},
    };
    const view = renderHook(() => useAssetDownload(() => {}), {
      wrapper: ({ children }) => <RuntimeProvider runtime={runtime}>{children}</RuntimeProvider>,
    });
    view.result.current({ id: 'asset-1' });
    await waitFor(() => expect(clicked).toEqual(opened));
  });
});

describe('the list Download answering refused', () => {
  function mountListDownload(mintError: unknown) {
    primeAssetRead();
    const failing: Transport = { request: () => Promise.reject(mintError) };
    const runtime: RuntimeHandle = {
      router: { auth: failing, forFeature: () => failing, external: () => noFetch },
      setActingUser: () => {},
      resetDemo: () => {},
    };
    const failures: unknown[] = [];
    const view = renderHook(() => useAssetDownload((err) => failures.push(err)), {
      wrapper: ({ children }) => <RuntimeProvider runtime={runtime}>{children}</RuntimeProvider>,
    });
    return { view, failures };
  }

  it('403 invalidates the file read and still reports the failure', async () => {
    const { view, failures } = mountListDownload(refused403());
    view.result.current({ id: 'asset-1' });
    await waitFor(() => expect(failures).toHaveLength(1));
    expect(assetReadInvalidated()).toBe(true);
  });

  it('500 reports the failure without invalidating the file read', async () => {
    const { view, failures } = mountListDownload(server500());
    view.result.current({ id: 'asset-1' });
    await waitFor(() => expect(failures).toHaveLength(1));
    expect(assetReadInvalidated()).toBe(false);
  });
});

describe('a refused mint on the app client', () => {
  it('is sent once and re-reads the asset once', async () => {
    let assetReads = 0;
    let mints = 0;
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.path.includes('/download')) {
          mints += 1;
          // Let the probe's first asset read settle before the mint refuses, as when a person
          // has had the file open a while.
          await new Promise((resolve) => setTimeout(resolve, 100));
          throw refused403();
        }
        if (req.method === 'GET' && req.path === '/v1/workspace/assets/asset-1') {
          assetReads += 1;
          return imageAsset() as T;
        }
        throw new Error(`unexpected ${req.method} ${req.path}`);
      },
    };
    const runtime: RuntimeHandle = {
      router: { auth: transport, forFeature: () => transport, external: () => noFetch },
      setActingUser: () => {},
      resetDemo: () => {},
    };
    const AssetProbe = () => {
      useWorkspaceAsset('asset-1');
      return null;
    };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['workspace']} migrated={['workspace']}>
            <AssetProbe />
            <FileView asset={imageAsset()} shareLinkId={null} linkEnd={null} onBack={() => {}} />
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    expect(await screen.findByText(/could not be loaded here/)).toBeTruthy();
    await waitFor(() => expect(assetReads).toBe(2), { timeout: 5000 });
    // Past the app client's first retry backoff: a retried refused mint would re-read again.
    await new Promise((resolve) => setTimeout(resolve, 1600));
    expect(mints).toBe(1);
    expect(assetReads).toBe(2);
  });
});
