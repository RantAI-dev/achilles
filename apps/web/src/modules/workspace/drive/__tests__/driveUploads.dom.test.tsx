// Drive uploads on the demo door: the New menu's Upload item where creating is allowed (and
// nowhere else), progress in the panel, the storage-limit banner, and Download through the
// presigned JSON answer. The demo store outlives one test, so each starts from the fixtures.
// "Not offered" is asserted on a match count: a failing `expect(element).toBeNull()` makes bun
// serialize the whole React-fiber element, which hangs the run instead of reporting the rule.
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient } from '@tanstack/react-query';
import { demoRuntime } from '../../../../api/demoRuntime';
import { ApiError, isApiError } from '../../../../api/errors';
import type { FetchLike } from '../../../../api/http';
import { workspaceKeys } from '../../../../api/queries/workspaceKeys';
import type { RuntimeHandle } from '../../../../api/RuntimeProvider';
import { DriveStorageLimitBanner, DriveUploadsPanel } from '../DriveUploadsPanel';
import type { UploadItem } from '../../uploads/useDriveUploads';
import {
  ALEX_ID,
  JORDAN_ID,
  PersonaSwitcher,
  TAYLOR_ID,
  driveRuntime,
  mountDrive,
  resetDemo,
  setSelectedSpace,
  switchToUser,
  waitForRequest,
  type DemoRewrite,
  type RecordedRequest,
} from './demoDriveHarness';

const COMPANY_SPACE_ID = '7a1e0000-0000-4000-8000-000000000001';
const STORAGE_LIMIT_TEXT =
  'Your organization has reached its Workspace storage limit. Delete files or empty Trash to free space.';

afterEach(() => {
  cleanup();
  resetDemo();
});

/** Opens the New menu and hands back its Upload files item. */
async function openNewMenu(): Promise<HTMLElement> {
  await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
  return screen.findByRole('menuitem', { name: 'Upload files' });
}

async function uploadViaInput(name: string): Promise<void> {
  const input = document.querySelector('input[type="file"]');
  expect(input).toBeTruthy();
  const file = new File(['%PDF-1.7 drive upload'], name, { type: 'application/pdf' });
  await fireEvent.change(input!, { target: { files: [file] } });
}

/** A runtime whose presigned PUTs take `delayMs`, so progress is on screen long enough to read. */
function delayedRuntime(recorded: RecordedRequest[], delayMs: number): RuntimeHandle {
  const base = driveRuntime(recorded);
  const demo = demoRuntime!;
  const external: FetchLike = async (input, init) => {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return demo.fetch(input, init);
  };
  return { ...base, router: { ...base.router, external: () => external } };
}

describe('Upload in the New menu', () => {
  it('offers Upload files to an editor in My Drive', async () => {
    mountDrive(driveRuntime([]));
    await screen.findByRole('table');
    expect(await openNewMenu()).toBeTruthy();
  });

  it('keeps the menu visible on a server door with no creatable kind', async () => {
    mountDrive(undefined, { access: { capabilities: ['workspace'], migrated: ['workspace'] } });
    await screen.findByRole('table');
    expect(await openNewMenu()).toBeTruthy();
    expect(screen.queryAllByRole('menuitem', { name: 'Document' }).length).toBe(0);
  });

  it('is not offered to a viewer of a Space', async () => {
    mountDrive(driveRuntime([]), { extra: <PersonaSwitcher /> });
    await screen.findByRole('table');
    act(() => switchToUser!(JORDAN_ID));
    act(() => setSelectedSpace!(COMPANY_SPACE_ID));
    expect(await screen.findByText('Read-only')).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: /^New$/ }).length).toBe(0);
    expect(document.querySelectorAll('input[type="file"]').length).toBe(0);
  });

  it('is not offered to a guest in My Drive', async () => {
    mountDrive(driveRuntime([]), { extra: <PersonaSwitcher /> });
    await screen.findByRole('table');
    act(() => switchToUser!(TAYLOR_ID));
    await userEvent.click(screen.getByRole('button', { name: 'My Drive' }));
    await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
    expect(await screen.findByRole('menuitem', { name: 'Document' })).toBeTruthy();
    expect(screen.queryAllByRole('menuitem', { name: 'Upload files' }).length).toBe(0);
    expect(document.querySelectorAll('input[type="file"]').length).toBe(0);
  });
});

describe('uploading through the panel', () => {
  it('shows progress, then the file joins the list', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(delayedRuntime(recorded, 250));
    await screen.findByRole('table');
    await openNewMenu();
    await uploadViaInput('notes.pdf');

    const bar = await screen.findByRole('progressbar', { name: 'Uploading notes.pdf' });
    expect(bar.getAttribute('aria-valuenow')).toBe('0');

    // Progress then completes: the bar leaves the uploading state and the row settles.
    await waitFor(() => {
      expect(screen.queryAllByRole('progressbar').length).toBe(0);
    });
    expect(await screen.findByText('Added to Drive')).toBeTruthy();

    const table = await screen.findByRole('table');
    await waitFor(() => {
      expect(within(table).getByText('notes.pdf')).toBeTruthy();
    });
    await waitForRequest(recorded, (r) => r.method === 'POST' && r.path === '/v1/workspace/uploads');
    await waitForRequest(recorded, (r) => r.method === 'POST' && r.path === '/v1/workspace/files');
  });

  it('an attached upload refreshes the storage figures', async () => {
    const recorded: RecordedRequest[] = [];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    for (const epoch of [0, 1, 2, 3]) {
      client.setQueryData(workspaceKeys.storage(epoch), { usedBytes: 0, activeBytes: 0, trashBytes: 0, limitBytes: 100 });
    }
    mountDrive(driveRuntime(recorded), { client });
    await screen.findByRole('table');
    await openNewMenu();
    await uploadViaInput('notes.pdf');

    await waitFor(() => {
      const queries = client.getQueryCache().findAll({ queryKey: ['workspace'] });
      const live = queries.find((query) => query.queryKey[2] === 'assets')?.queryKey[1];
      const refreshed = queries
        .filter((query) => query.queryKey[2] === 'storage' && query.state.isInvalidated)
        .map((query) => query.queryKey[1]);
      expect(live).toBeDefined();
      expect(refreshed).toEqual([live]);
    });
  });

  it('a stored thumbnail refreshes the storage figures again', async () => {
    const recorded: RecordedRequest[] = [];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    for (const epoch of [0, 1, 2, 3]) {
      client.setQueryData(workspaceKeys.storage(epoch), { usedBytes: 0, activeBytes: 0, trashBytes: 0, limitBytes: 100 });
    }
    // The thumbnail maker needs a bitmap and a canvas; happy-dom has neither, so stand-ins
    // are installed for this test only. The bitmap gate holds the thumbnail until the attach
    // refresh has settled, so only the thumbnail store can refresh storage afterwards.
    let releaseBitmap: () => void = () => {};
    const bitmapGate = new Promise<void>((resolve) => {
      releaseBitmap = resolve;
    });
    const globals = globalThis as { createImageBitmap?: unknown; OffscreenCanvas?: unknown };
    const previousBitmap = globals.createImageBitmap;
    const previousCanvas = globals.OffscreenCanvas;
    let entered = false;
    globals.createImageBitmap = () => {
      entered = true;
      return bitmapGate.then(() => ({ width: 800, height: 600, close: () => {} }));
    };
    globals.OffscreenCanvas = class {
      constructor(
        public width = 0,
        public height = 0
      ) {}
      getContext() {
        return { drawImage: () => {}, fillRect: () => {} };
      }
      async convertToBlob() {
        // A minimal real JPEG (SOI, APP0, SOF0 300x200, EOI): the demo door sniffs the
        // bytes and reads the dimensions from the header, like the server does.
        const jpeg = new Uint8Array([
          0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00,
          0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0xc8, 0x01,
          0x2c, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
        ]);
        return new Blob([jpeg], { type: 'image/jpeg' });
      }
    };
    try {
      mountDrive(driveRuntime(recorded), { client });
      await screen.findByRole('table');
      await openNewMenu();
      const input = document.querySelector('input[type="file"]');
      expect(input).toBeTruthy();
      const jpeg = new Uint8Array(1024);
      jpeg.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
      const file = new File([jpeg], 'photo.jpg', { type: 'image/jpeg' });
      await fireEvent.change(input!, { target: { files: [file] } });

      const storageState = () => {
        const queries = client.getQueryCache().findAll({ queryKey: ['workspace'] });
        const live = queries.find((query) => query.queryKey[2] === 'assets')?.queryKey[1];
        return {
          live,
          query: queries.find((query) => query.queryKey[2] === 'storage' && query.queryKey[1] === live),
          gets: recorded.filter((r) => r.method === 'GET' && r.path === '/v1/workspace/storage').length,
        };
      };
      // The thumbnail maker runs only after the attach refresh has fired, so its entry is
      // the sync point: settle that refresh, clear it, and only the store can re-refresh.
      await waitFor(() => expect(entered).toBe(true));
      await waitFor(() => {
        const state = storageState();
        expect(state.live).toBeDefined();
        expect(state.query?.state.fetchStatus).toBe('idle');
      });
      const settled = storageState();
      act(() => {
        client.setQueryData(workspaceKeys.storage(settled.live as number), {
          usedBytes: 0,
          activeBytes: 0,
          trashBytes: 0,
          limitBytes: 100,
        });
      });
      expect(storageState().query?.state.isInvalidated).toBe(false);

      releaseBitmap();
      await waitForRequest(recorded, (r) => r.method === 'PUT' && r.path.split('?')[0].endsWith('/thumbnail'));
      await waitFor(() => {
        const state = storageState();
        expect(state.gets > settled.gets || state.query?.state.isInvalidated === true).toBe(true);
      });
    } finally {
      globals.createImageBitmap = previousBitmap;
      globals.OffscreenCanvas = previousCanvas;
    }
  });

  it('a full org shows the storage-limit banner and no Retry', async () => {
    const refuse: DemoRewrite = (req, body) => {
      if (req.method === 'POST' && req.path === '/v1/workspace/uploads') {
        throw new ApiError({ status: 409, code: 'workspace_storage_limit_reached', message: STORAGE_LIMIT_TEXT });
      }
      return body;
    };
    mountDrive(driveRuntime([], refuse));
    await screen.findByRole('table');
    await openNewMenu();
    await uploadViaInput('big.pdf');

    // The row settles as failed in the same render that decides the banner, so once Dismiss is
    // there the banner is either on screen or the code did not select it: no waiting on a timeout.
    await screen.findByRole('button', { name: 'Dismiss upload of big.pdf' });
    const banners = screen.queryAllByRole('alert');
    expect(banners.length).toBe(1);
    expect(banners[0].textContent).toContain(STORAGE_LIMIT_TEXT);
    expect(await screen.findByText('big.pdf')).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'Retry upload of big.pdf' }).length).toBe(0);
  });

  it('enqueueing again does not bring back a dismissed storage banner for the old failed row', async () => {
    let initAttempts = 0;
    const refuseFirst: DemoRewrite = (req, body) => {
      if (req.method === 'POST' && req.path === '/v1/workspace/uploads') {
        initAttempts += 1;
        if (initAttempts === 1) {
          throw new ApiError({ status: 409, code: 'workspace_storage_limit_reached', message: STORAGE_LIMIT_TEXT });
        }
      }
      return body;
    };
    mountDrive(driveRuntime([], refuseFirst));
    await screen.findByRole('table');
    await openNewMenu();
    await uploadViaInput('big.pdf');
    await screen.findByRole('button', { name: 'Dismiss upload of big.pdf' });
    expect(screen.queryAllByRole('alert').length).toBe(1);

    await userEvent.click(screen.getByRole('button', { name: 'Dismiss storage limit message' }));
    expect(screen.queryAllByRole('alert').length).toBe(0);

    await openNewMenu();
    await uploadViaInput('small.pdf');
    const table = await screen.findByRole('table');
    await waitFor(() => {
      expect(within(table).getByText('small.pdf')).toBeTruthy();
    });
    expect(screen.queryAllByRole('alert').length).toBe(0);
  });
});

/** A runtime whose presigned PUTs hang until their abort signal fires. */
function hangingPutRuntime(
  recorded: RecordedRequest[],
  state: { puts: number; aborted: boolean }
): RuntimeHandle {
  const base = driveRuntime(recorded);
  const external: FetchLike = (_input, init) => {
    state.puts += 1;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        state.aborted = true;
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });
  };
  return { ...base, router: { ...base.router, external: () => external } };
}

describe('the queue is tied to the session', () => {
  it('a persona switch cancels the upload and clears the panel', async () => {
    const state = { puts: 0, aborted: false };
    mountDrive(hangingPutRuntime([], state), { extra: <PersonaSwitcher /> });
    await screen.findByRole('table');
    await openNewMenu();
    await uploadViaInput('notes.pdf');
    await screen.findByRole('progressbar', { name: 'Uploading notes.pdf' });

    act(() => switchToUser!(JORDAN_ID));
    await waitFor(() => {
      expect(screen.queryAllByRole('progressbar').length).toBe(0);
    });
    expect(state.aborted).toBe(true);
    expect(screen.queryAllByText('Upload cancelled').length).toBe(0);
  });

  it('unmounting the Drive aborts the PUT', async () => {
    const state = { puts: 0, aborted: false };
    const mounted = mountDrive(hangingPutRuntime([], state));
    await screen.findByRole('table');
    await openNewMenu();
    await uploadViaInput('notes.pdf');
    await screen.findByRole('progressbar', { name: 'Uploading notes.pdf' });

    act(() => mounted.unmount());
    expect(state.aborted).toBe(true);
  });
});

/** Uploads+attaches one PDF on the demo door itself, as the default persona. */
async function seedUploadedFile(title: string, contentType = 'application/pdf'): Promise<string> {
  const fetch = demoRuntime!.fetch;
  fetch.setActingUser(ALEX_ID);
  const bytes = new TextEncoder().encode('%PDF-1.7 seeded file\n');
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  const sha256 = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  const created = await fetch('/v1/workspace/uploads', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ filename: title, contentType, sizeBytes: bytes.byteLength, sha256 }),
  });
  expect(created.status).toBe(201);
  const body = (await created.json()) as {
    blob: { id: string };
    upload: { url: string; headers: { name: string; value: string }[] };
  };
  const headers: Record<string, string> = {};
  for (const h of body.upload.headers) headers[h.name] = h.value;
  expect((await fetch(body.upload.url, { method: 'PUT', headers, body: bytes })).status).toBe(200);
  expect(
    (
      await fetch(`/v1/blobs/${body.blob.id}/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
    ).status
  ).toBe(200);
  const attached = await fetch('/v1/workspace/files', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ blobId: body.blob.id }),
  });
  expect(attached.status).toBe(201);
  return ((await attached.json()) as { id: string }).id;
}

describe('Download', () => {
  // A browser saves a `download` anchor's file; happy-dom would navigate its one shared window to
  // the `blob:` href instead, and every later mount of the Drive then opens on Home.
  const downloads: { href: string; download: string }[] = [];
  const realCreateElement = document.createElement.bind(document);
  beforeEach(() => {
    downloads.length = 0;
    document.createElement = ((tagName: string) => {
      const el = realCreateElement(tagName);
      if (tagName.toLowerCase() === 'a') {
        const anchor = el as HTMLAnchorElement;
        anchor.click = () => {
          downloads.push({ href: anchor.href, download: anchor.download });
        };
      }
      return el;
    }) as typeof document.createElement;
  });
  afterEach(() => {
    document.createElement = realCreateElement;
  });

  it('the row menu downloads through the download route, never a redirect fetch', async () => {
    const assetId = await seedUploadedFile('report.pdf');
    const recorded: RecordedRequest[] = [];
    const externalCalls: string[] = [];
    const base = driveRuntime(recorded);
    const demo = demoRuntime!;
    const external: FetchLike = async (input, init) => {
      externalCalls.push(String(input));
      return demo.fetch(input, init);
    };
    mountDrive({ ...base, router: { ...base.router, external: () => external } });
    const table = await screen.findByRole('table');
    const row = within(table).getByText('report.pdf').closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: 'More actions' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Download' }));

    const download = await waitForRequest(
      recorded,
      (r) => r.method === 'GET' && r.path.includes(`/v1/workspace/assets/${assetId}/download`)
    );
    expect(download.path).toContain('variant=file');
    // The presigned bytes are fetched through `external` (never the recorded transport),
    // and only after the download route answered.
    await waitFor(() => {
      expect(externalCalls.some((u) => u.includes('demo-downloads'))).toBe(true);
    });
    await waitFor(() => {
      expect(downloads.map((d) => d.download)).toEqual(['report.pdf']);
    });
  });

  it('a non-file row menu offers no Download', async () => {
    mountDrive(driveRuntime([]));
    await userEvent.click(screen.getByRole('button', { name: 'My Drive' }));
    await screen.findByRole('heading', { level: 1, name: 'My Drive' });
    const table = await screen.findByRole('table');
    const row = within(table).getByText('Personal Q1 Leadership Scratchpad').closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: 'More actions' }));
    await screen.findByRole('menuitem', { name: 'Open' });
    expect(screen.queryAllByRole('menuitem', { name: 'Download' }).length).toBe(0);
  });

  it('the open file view downloads a file no editor here opens', async () => {
    // A PDF now opens in the preview; an archive is a type no viewer here opens.
    const assetId = await seedUploadedFile('card-scans.zip', 'application/zip');
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded));
    await userEvent.click(await screen.findByText('card-scans.zip'));
    expect(await screen.findByText('There is no preview for this type of file here. Download it to open it.')).toBeTruthy();
    await userEvent.click(screen.getAllByRole('button', { name: 'Download' })[0]!);
    await waitForRequest(
      recorded,
      (r) => r.method === 'GET' && r.path.includes(`/v1/workspace/assets/${assetId}/download`)
    );
  });
});

describe('the server upload limits in the panel', () => {
  it('a file over the limit is refused before any request, naming the limit, and the rest upload', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded), {
      access: { capabilities: ['workspace'], migrated: ['workspace'] },
      uploadLimits: { maxBytes: 10, storageConfigured: true },
    });
    await screen.findByRole('table');
    await openNewMenu();
    const input = document.querySelector('input[type="file"]');
    expect(input).toBeTruthy();
    const big = new File(['%PDF-1.7 oversized!!'], 'big.pdf', { type: 'application/pdf' });
    const small = new File(['%PDF-1.7 '], 'small.pdf', { type: 'application/pdf' });
    await fireEvent.change(input!, { target: { files: [big, small] } });

    expect(await screen.findByText(/larger than the 10 B limit/)).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'Retry upload of big.pdf' }).length).toBe(0);

    const table = await screen.findByRole('table');
    await waitFor(() => {
      expect(within(table).getByText('small.pdf')).toBeTruthy();
    });
    const inits = recorded.filter((r) => r.method === 'POST' && r.path === '/v1/workspace/uploads');
    expect(inits).toHaveLength(1);
    expect((inits[0].body as { filename: string }).filename).toBe('small.pdf');
  });

  it('with storage off Upload is not offered and the reason is on screen', async () => {
    mountDrive(driveRuntime([]), {
      uploadLimits: { maxBytes: null, storageConfigured: false },
    });
    await screen.findByRole('table');
    expect(await screen.findByText(/turned off here/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
    expect(await screen.findByRole('menuitem', { name: 'Document' })).toBeTruthy();
    expect(screen.queryAllByRole('menuitem', { name: 'Upload files' }).length).toBe(0);
    expect(document.querySelectorAll('input[type="file"]').length).toBe(0);
  });

  it('with storage off Trash carries no upload notice, because it never offers Upload', async () => {
    mountDrive(driveRuntime([]), {
      uploadLimits: { maxBytes: null, storageConfigured: false },
    });
    expect(await screen.findByText(/turned off here/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Trash' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Trash' })).toBeTruthy();
    expect(screen.queryAllByText(/turned off here/).length).toBe(0);
  });
});

describe('the uploads panel rows', () => {
  it('hides Cancel once the file is attached, and shows it before', () => {
    const attached: UploadItem = {
      id: 'u-attached',
      name: 'attached.jpg',
      status: 'attaching',
      step: 'attaching',
      progress: 1,
      error: null,
      retryable: true,
      spaceId: null,
      assetId: 'asset-1',
    };
    const pending: UploadItem = {
      id: 'u-pending',
      name: 'pending.pdf',
      status: 'uploading',
      step: 'uploading',
      progress: 0,
      error: null,
      retryable: true,
      spaceId: null,
      assetId: null,
    };
    render(
      <DriveUploadsPanel uploads={[attached, pending]} onCancel={() => {}} onRetry={() => {}} onDismiss={() => {}} />
    );
    expect(screen.queryAllByRole('button', { name: 'Cancel upload of attached.jpg' }).length).toBe(0);
    expect(screen.queryAllByRole('button', { name: 'Cancel upload of pending.pdf' }).length).toBe(1);
  });

  it('shows Cancel beside Retry on a row that failed at its attach step', async () => {
    const failed: UploadItem = {
      id: 'u-failed',
      name: 'failed.pdf',
      status: 'failed',
      step: 'attaching',
      progress: 1,
      error: null,
      retryable: true,
      spaceId: null,
      assetId: null,
    };
    const cancelled: string[] = [];
    render(
      <DriveUploadsPanel
        uploads={[failed]}
        onCancel={(id) => cancelled.push(id)}
        onRetry={() => {}}
        onDismiss={() => {}}
      />
    );
    expect(screen.queryAllByRole('button', { name: 'Retry upload of failed.pdf' }).length).toBe(1);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel upload of failed.pdf' }));
    expect(cancelled).toEqual(['u-failed']);
  });

  it('keeps focus in the row when Cancel settles it and when a failed cancel restores it', async () => {
    const failed: UploadItem = {
      id: 'u-failed',
      name: 'failed.pdf',
      status: 'failed',
      step: 'attaching',
      progress: 1,
      error: null,
      retryable: true,
      spaceId: null,
      assetId: null,
    };
    let setRowStatus: ((status: UploadItem['status']) => void) | null = null;
    const Harness = () => {
      const [uploads, setUploads] = useState<UploadItem[]>([failed]);
      setRowStatus = (status) => setUploads((rows) => rows.map((u) => ({ ...u, status })));
      return (
        <DriveUploadsPanel
          uploads={uploads}
          onCancel={(id) =>
            setUploads((rows) => rows.map((u) => (u.id === id ? { ...u, status: 'cancelled' as const } : u)))
          }
          onRetry={() => {}}
          onDismiss={() => {}}
        />
      );
    };
    render(<Harness />);

    const cancel = screen.getByRole('button', { name: 'Cancel upload of failed.pdf' });
    cancel.focus();
    expect(document.activeElement).toBe(cancel);
    await userEvent.click(cancel);

    const dismiss = await screen.findByRole('button', { name: 'Dismiss upload of failed.pdf' });
    expect(document.activeElement).toBe(dismiss);

    act(() => setRowStatus!('failed'));
    const retry = await screen.findByRole('button', { name: 'Retry upload of failed.pdf' });
    expect(document.activeElement).toBe(retry);

    act(() => setRowStatus!('attaching'));
    const cancelAgain = await screen.findByRole('button', { name: 'Cancel upload of failed.pdf' });
    expect(document.activeElement).toBe(cancelAgain);

    act(() => setRowStatus!('done'));
    const dismissDone = await screen.findByRole('button', { name: 'Dismiss upload of failed.pdf' });
    expect(document.activeElement).toBe(dismissDone);
  });

  it('a row whose cancel waits for the attach answer shows Cancelling… and no Cancel button', () => {
    const waiting: UploadItem = {
      id: 'u-waiting',
      name: 'waiting.pdf',
      status: 'attaching',
      step: 'attaching',
      progress: 1,
      error: null,
      retryable: true,
      spaceId: null,
      assetId: null,
      cancelPending: true,
    };
    render(
      <DriveUploadsPanel uploads={[waiting]} onCancel={() => {}} onRetry={() => {}} onDismiss={() => {}} />
    );
    expect(screen.getByText('Cancelling…')).toBeTruthy();
    expect(screen.queryAllByText('Adding to Drive…').length).toBe(0);
    expect(screen.queryAllByRole('button', { name: 'Cancel upload of waiting.pdf' }).length).toBe(0);
  });
});

describe('dismissing a row moves focus instead of dropping it', () => {
  function doneUpload(id: string, name: string): UploadItem {
    return {
      id,
      name,
      status: 'done',
      step: 'attaching',
      progress: 1,
      error: null,
      retryable: true,
      spaceId: null,
      assetId: `asset-${id}`,
    };
  }

  const DismissHarness: React.FC<{ initial: UploadItem[]; afterPanel?: React.ReactNode }> = ({
    initial,
    afterPanel,
  }) => {
    const [uploads, setUploads] = useState<UploadItem[]>(initial);
    return (
      <>
        <button type="button">Before panel</button>
        <DriveUploadsPanel
          uploads={uploads}
          onCancel={() => {}}
          onRetry={() => {}}
          onDismiss={(id) => setUploads((rows) => rows.filter((u) => u.id !== id))}
        />
        {afterPanel}
      </>
    );
  };

  it('keyboard dismissal of the first row lands focus on the next row control', async () => {
    render(<DismissHarness initial={[doneUpload('u1', 'one.pdf'), doneUpload('u2', 'two.pdf')]} />);
    const first = screen.getByRole('button', { name: 'Dismiss upload of one.pdf' });
    first.focus();
    expect(document.activeElement).toBe(first);
    await userEvent.keyboard('{Enter}');
    expect(screen.queryAllByRole('button', { name: 'Dismiss upload of one.pdf' }).length).toBe(0);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Dismiss upload of two.pdf' }));
  });

  it('mouse dismissal of the first row lands focus on the next row control', async () => {
    render(<DismissHarness initial={[doneUpload('u1', 'one.pdf'), doneUpload('u2', 'two.pdf')]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss upload of one.pdf' }));
    expect(screen.queryAllByRole('button', { name: 'Dismiss upload of one.pdf' }).length).toBe(0);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Dismiss upload of two.pdf' }));
  });

  it('dismissing the last row lands focus on the previous row control', async () => {
    render(
      <DismissHarness
        initial={[doneUpload('u1', 'one.pdf'), doneUpload('u2', 'two.pdf'), doneUpload('u3', 'three.pdf')]}
      />
    );
    const last = screen.getByRole('button', { name: 'Dismiss upload of three.pdf' });
    last.focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.queryAllByRole('button', { name: 'Dismiss upload of three.pdf' }).length).toBe(0);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Dismiss upload of two.pdf' }));
  });

  it('dismissing the only row lands focus on the next control after the panel', async () => {
    render(
      <DismissHarness
        initial={[doneUpload('u1', 'one.pdf')]}
        afterPanel={<button type="button">First file</button>}
      />
    );
    const only = screen.getByRole('button', { name: 'Dismiss upload of one.pdf' });
    only.focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.queryAllByRole('button', { name: 'Dismiss upload of one.pdf' }).length).toBe(0);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'First file' }));
  });

  it('dismissing a row that does not hold focus leaves focus where it was', async () => {
    render(<DismissHarness initial={[doneUpload('u1', 'one.pdf'), doneUpload('u2', 'two.pdf')]} />);
    const before = screen.getByRole('button', { name: 'Before panel' });
    before.focus();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss upload of one.pdf' }));
    expect(screen.queryAllByRole('button', { name: 'Dismiss upload of one.pdf' }).length).toBe(0);
    expect(document.activeElement).toBe(before);
  });

  it('skips inert and hidden controls after the panel and lands on the next visible one', async () => {
    render(
      <DismissHarness
        initial={[doneUpload('u1', 'one.pdf')]}
        afterPanel={
          <>
            <div
              ref={(el) => {
                el?.setAttribute('inert', '');
              }}
            >
              <button type="button">Inert control</button>
            </div>
            <button type="button" style={{ display: 'none' }}>
              Hidden control
            </button>
            <button type="button">First file</button>
          </>
        }
      />
    );
    const only = screen.getByRole('button', { name: 'Dismiss upload of one.pdf' });
    only.focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.queryAllByRole('button', { name: 'Dismiss upload of one.pdf' }).length).toBe(0);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'First file' }));
  });

  it('dismissing row 2 scans past a buttonless row 3 to row 4 instead of going backward', async () => {
    const attaching: UploadItem = {
      id: 'u3',
      name: 'three.pdf',
      status: 'attaching',
      step: 'attaching',
      progress: 1,
      error: null,
      retryable: true,
      spaceId: null,
      assetId: 'asset-u3',
    };
    render(
      <DismissHarness
        initial={[
          doneUpload('u1', 'one.pdf'),
          doneUpload('u2', 'two.pdf'),
          attaching,
          doneUpload('u4', 'four.pdf'),
        ]}
      />
    );
    expect(screen.queryAllByRole('button', { name: /upload of three\.pdf/ }).length).toBe(0);
    const second = screen.getByRole('button', { name: 'Dismiss upload of two.pdf' });
    second.focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.queryAllByRole('button', { name: 'Dismiss upload of two.pdf' }).length).toBe(0);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Dismiss upload of four.pdf' }));
  });

  it('dismissing the only quota-failed row as its banner unmounts lands on a surviving control, not the body', async () => {
    const quotaFailed: UploadItem = {
      id: 'u-quota',
      name: 'big.pdf',
      status: 'failed',
      step: 'starting',
      progress: 0,
      error: new ApiError({
        status: 409,
        code: 'workspace_storage_limit_reached',
        message: STORAGE_LIMIT_TEXT,
      }),
      retryable: false,
      spaceId: null,
      assetId: null,
    };
    const QuotaHarness: React.FC = () => {
      const [uploads, setUploads] = useState<UploadItem[]>([quotaFailed]);
      const bannerVisible = uploads.some(
        (u) => u.status === 'failed' && isApiError(u.error, 'workspace_storage_limit_reached')
      );
      return (
        <>
          <button type="button">New file</button>
          <DriveStorageLimitBanner visible={bannerVisible} onDismiss={() => {}} />
          <DriveUploadsPanel
            uploads={uploads}
            onCancel={() => {}}
            onRetry={() => {}}
            onDismiss={(id) => setUploads((rows) => rows.filter((u) => u.id !== id))}
          />
        </>
      );
    };
    render(<QuotaHarness />);
    expect(screen.queryAllByRole('alert').length).toBe(1);
    const dismiss = screen.getByRole('button', { name: 'Dismiss upload of big.pdf' });
    dismiss.focus();
    expect(document.activeElement).toBe(dismiss);
    await userEvent.keyboard('{Enter}');
    expect(screen.queryAllByRole('alert').length).toBe(0);
    expect(screen.queryAllByRole('button', { name: 'Dismiss upload of big.pdf' }).length).toBe(0);
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'New file' }));
  });
});
