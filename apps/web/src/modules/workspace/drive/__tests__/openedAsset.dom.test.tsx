// The opened file on the demo door. The server's record decides what the open view shows: the rights
// come from its `access`, the prototype content from the demo's workspace-content fixture.
import { afterEach, describe, expect, it } from 'bun:test';
import { expectAbsent } from '../../../../test/expectAbsent';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AssetResponse } from '../../../../api/clients/workspace';
import { demoRuntime } from '../../../../api/demoRuntime';
import { ApiError } from '../../../../api/errors';
import { createFetchTransport, type Transport, type TransportRequest } from '../../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../../api/RuntimeProvider';
import { AchillesShell } from '../../../../components/layout/AchillesShell';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider } from '../../../../store/AchillesContext';
import type { WorkspaceAsset } from '../../../../types/achilles';
import { FormView } from '../../views/FormView';
import { ALEX_ID } from './demoDriveHarness';
import { fakeWsTransport } from './shareLinkOpenHarness';

const PRODUCT_LAUNCH_PLAN = '5006adc9-ab6f-58c6-9997-b44aacfa4ef0';
const CUSTOMER_FEEDBACK_SURVEY = '304a6457-9782-59e2-8e4d-d324f4109199';
const PRODUCT_ROADMAP = 'b62e0f49-9497-5dc1-b67e-ab41b5e8633d';
const NOT_AVAILABLE = 'This file is not available. It may have been moved, or your access changed.';
const EMPLOYEE_HANDBOOK = '7a1e0000-0000-4000-8000-000000000003';

// Starring writes the demo store, which outlives one test, so each test starts from the fixtures.
afterEach(() => {
  demoRuntime!.fetch.reset();
});

/** The demo door, except that one asset's record is answered as `rewrite` says (another role, say). */
function servedWith(assetId: string, rewrite: (record: AssetResponse) => AssetResponse, onRequest?: (path: string) => void): RuntimeHandle {
  const demo = demoRuntime!;
  const demoTransport = createFetchTransport({ fetch: demo.fetch, baseUrl: '' });
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      onRequest?.(req.path);
      const body = await demoTransport.request<T>(req);
      if (req.method === 'GET' && req.path === `/v1/workspace/assets/${assetId}`) {
        return rewrite(body as unknown as AssetResponse) as unknown as T;
      }
      return body;
    },
  };
  return {
    router: { auth: transport, forFeature: () => transport, external: () => demo.fetch },
    setActingUser: () => {},
    resetDemo: () => {},
  };
}

function mountDrive(runtime?: RuntimeHandle, client?: QueryClient) {
  window.history.replaceState(null, '', '/workspace');
  const shell = (
    <AchillesProvider dataSource={seedWorkspaceDataSource}>
      <TooltipProvider>
        <AchillesShell />
      </TooltipProvider>
    </AchillesProvider>
  );
  const routed = runtime ? <RuntimeProvider runtime={runtime}>{shell}</RuntimeProvider> : shell;
  return render(client ? <QueryClientProvider client={client}>{routed}</QueryClientProvider> : routed);
}

function headingTexts(): (string | null)[] {
  return screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Uploads one file as Alex on the demo door and attaches it, as in filePreviewDemoDoor. */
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

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]);
const MP4_BYTES = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);

const refused404 = () => new ApiError({ status: 404, code: 'not_found', message: 'Not found' });

/** Brings the window back to focus, as a person returning to the tab does. */
function windowFocus(): void {
  act(() => {
    window.dispatchEvent(new Event('focus'));
  });
}

describe('opened file on the demo door', () => {
  it('opens a doc from its row and shows its title and editor', async () => {
    mountDrive();
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    expect(await screen.findByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();
    expect(headingTexts()).toContain('Q4 Product Launch Plan');
    expect(screen.queryAllByText('Read-only', { exact: true })).toHaveLength(0);
  });

  it('a viewer role hides the edit controls', async () => {
    mountDrive(
      servedWith(PRODUCT_LAUNCH_PLAN, (record) => ({
        ...record,
        access: { ...record.access, role: 'viewer', canRename: false, canMove: false, canShare: false },
      }))
    );
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    expect(await screen.findByText('Read-only preview')).toBeTruthy();
    expect(screen.getByText('Read-only', { exact: true })).toBeTruthy();
    expect(screen.queryAllByText('Document editor')).toHaveLength(0);
    expect(screen.queryAllByText(/editors online|Live Sync/)).toHaveLength(0);
  });

  it('a file the server does not show opens the not-available state, and Back to Drive returns to the list', async () => {
    // Recent lists only files the viewer can open, so the missing record is served for this one.
    mountDrive(
      servedWith(EMPLOYEE_HANDBOOK, () => {
        throw new ApiError({ status: 404, code: 'not_found', message: 'Not found' });
      })
    );
    await userEvent.click(await screen.findByText('Employee handbook'));
    expect(await screen.findByText(NOT_AVAILABLE)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Back to Drive' }));
    const table = await screen.findByRole('table');
    expect(within(table).getAllByRole('row').length).toBeGreaterThan(1);
    expect(headingTexts()).toEqual(['Recent']);
  });

  it('a file the New menu creates opens in its editor', async () => {
    mountDrive();
    await userEvent.click(await screen.findByRole('button', { name: /^New$/ }));
    const items = await screen.findAllByRole('menuitem');
    await userEvent.click(items.find((item) => item.textContent?.trim() === 'Document')!);
    expect(await screen.findByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();
    expect(headingTexts()).toContain('Untitled Document');
  });

  it('a file kind opens the file view, and not that access was lost', async () => {
    mountDrive(servedWith(EMPLOYEE_HANDBOOK, (record) => ({ ...record, kind: 'file' })));
    await userEvent.click(await screen.findByText('Employee handbook'));
    expect(await screen.findByRole('heading', { level: 1, name: 'Employee handbook' })).toBeTruthy();
    expectAbsent(screen.queryByText(NOT_AVAILABLE));
    expectAbsent(screen.queryByText('This type of file cannot be opened here yet.'));
  });

  it('a Base from a template is created on the server, opens, and is starred there', async () => {
    const asked: string[] = [];
    mountDrive(servedWith('', (record) => record, (path) => asked.push(path)), new QueryClient());
    await userEvent.click(await screen.findByRole('button', { name: /^New$/ }));
    const items = await screen.findAllByRole('menuitem');
    await userEvent.click(items.find((item) => item.textContent?.trim() === 'Base')!);
    await userEvent.click(await screen.findByRole('button', { name: 'Create Base' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Star Base' }));
    expect(await screen.findByRole('button', { name: 'Unstar Base' })).toBeTruthy();
    expect(asked).toContain('/v1/workspace/assets');
    expect(asked.some((path) => path.endsWith('/star'))).toBe(true);
  });

  it('closes the file when a later read is refused, although the first one is cached', async () => {
    let refuse = false;
    const client = new QueryClient();
    const runtime = servedWith(PRODUCT_LAUNCH_PLAN, (record) => {
      if (refuse) throw new ApiError({ status: 404, code: 'not_found', message: 'Not found' });
      return record;
    });
    mountDrive(runtime, client);
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    expect(await screen.findByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();
    refuse = true;
    await act(() => client.invalidateQueries({ queryKey: ['workspace'] }));
    expect(await screen.findByText(NOT_AVAILABLE)).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'AI Writing Assist' })).toHaveLength(0);
  });

  it('names the Space and offers Move as the server says, not as the context says', async () => {
    mountDrive(
      servedWith(PRODUCT_LAUNCH_PLAN, (record) => ({
        ...record,
        space: { id: '7a1e0000-0000-4000-8000-0000000000ff', name: 'Only On The Server' },
        access: { ...record.access, canMove: false },
      }))
    );
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    expect(await screen.findByText(/^Only On The Server · Updated/)).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Move to Space' }));
  });

  it('starring from the opened header goes to the server, and the header shows the server record', async () => {
    mountDrive();
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    await userEvent.click(await screen.findByRole('button', { name: 'Unstar file' }));
    expect(await screen.findByRole('button', { name: 'Star file' })).toBeTruthy();
  });

  it('a window focus re-reads the open doc and closes it when refused; a grant back reopens it', async () => {
    let refuse = false;
    mountDrive(
      servedWith(PRODUCT_LAUNCH_PLAN, (record) => {
        if (refuse) throw refused404();
        return record;
      }),
      new QueryClient()
    );
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    expect(await screen.findByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();

    refuse = true;
    windowFocus();
    expect(await screen.findByText(NOT_AVAILABLE)).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'AI Writing Assist' })).toHaveLength(0);

    // The grant comes back: the next open reads the file again and shows the editor.
    refuse = false;
    await userEvent.click(screen.getByRole('button', { name: 'Back to Drive' }));
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    expect(await screen.findByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();
    expect(screen.queryAllByText(NOT_AVAILABLE)).toHaveLength(0);
  });

  it('a window focus closes an open image when the re-read is refused and revokes its object URL', async () => {
    const asset = await attachedAsset('photo.png', 'image/png', PNG_BYTES);
    let refuse = false;
    const revoked: string[] = [];
    const realRevoke = URL.revokeObjectURL;
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
      realRevoke?.call(URL, url);
    };
    try {
      mountDrive(
        servedWith(asset.id, (record) => {
          if (refuse) throw refused404();
          return record;
        }),
        new QueryClient()
      );
      await userEvent.click(await screen.findByText('photo.png'));
      const img = (await screen.findByAltText('photo.png')) as HTMLImageElement;
      expect(img.src.startsWith('blob:')).toBe(true);
      const src = img.src;

      refuse = true;
      windowFocus();
      expect(await screen.findByText(NOT_AVAILABLE)).toBeTruthy();
      expect(screen.queryAllByAltText('photo.png')).toHaveLength(0);
      expect(revoked).toContain(src);
    } finally {
      URL.revokeObjectURL = realRevoke;
    }
  });

  it("a second ready re-reads the open doc and closes it when refused; the page's first does not", async () => {
    let refuse = false;
    let assetReads = 0;
    const runtime = servedWith(
      PRODUCT_LAUNCH_PLAN,
      (record) => {
        if (refuse) throw refused404();
        return record;
      },
      (path) => {
        if (path === `/v1/workspace/assets/${PRODUCT_LAUNCH_PLAN}`) assetReads += 1;
      }
    );
    const fake = fakeWsTransport();
    runtime.ws = fake.ws;
    mountDrive(runtime, new QueryClient());
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    expect(await screen.findByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();
    const readsAfterOpen = assetReads;

    refuse = true;
    act(() => fake.emit({ type: 'ready', userId: 'user-1', orgId: 'org-1' }));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(assetReads).toBe(readsAfterOpen);
    expect(screen.getByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();

    act(() => fake.emit({ type: 'ready', userId: 'user-1', orgId: 'org-1' }));
    expect(await screen.findByText(NOT_AVAILABLE)).toBeTruthy();
    expect(assetReads).toBeGreaterThan(readsAfterOpen);
    expect(screen.queryAllByRole('button', { name: 'AI Writing Assist' })).toHaveLength(0);
  });

  it('a resync re-reads the open doc and closes it when refused', async () => {
    let refuse = false;
    const runtime = servedWith(PRODUCT_LAUNCH_PLAN, (record) => {
      if (refuse) throw refused404();
      return record;
    });
    const fake = fakeWsTransport();
    runtime.ws = fake.ws;
    mountDrive(runtime, new QueryClient());
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    expect(await screen.findByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();

    refuse = true;
    act(() => fake.emitResync());
    expect(await screen.findByText(NOT_AVAILABLE)).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'AI Writing Assist' })).toHaveLength(0);
  });

  it('a focus re-read that still answers keeps the video open and mints nothing new', async () => {
    const asset = await attachedAsset('clip.mp4', 'video/mp4', MP4_BYTES);
    let downloads = 0;
    let assetReads = 0;
    const runtime = servedWith(
      asset.id,
      (record) => record,
      (path) => {
        if (path.includes('/download')) downloads += 1;
        if (path === `/v1/workspace/assets/${asset.id}`) assetReads += 1;
      }
    );
    mountDrive(runtime, new QueryClient());
    await userEvent.click(await screen.findByText('clip.mp4'));
    expect(await screen.findByLabelText('clip.mp4')).toBeTruthy();
    const downloadsAfterOpen = downloads;
    const readsAfterOpen = assetReads;

    windowFocus();
    await waitFor(() => expect(assetReads).toBeGreaterThan(readsAfterOpen));
    expect(screen.getByLabelText('clip.mp4')).toBeTruthy();
    expect(screen.queryAllByText(NOT_AVAILABLE)).toHaveLength(0);
    expect(downloads).toBe(downloadsAfterOpen);
  });

  it('one tab return sends one asset read, not one per return signal', async () => {
    let assetReads = 0;
    const runtime = servedWith(
      PRODUCT_LAUNCH_PLAN,
      (record) => record,
      (path) => {
        if (path === `/v1/workspace/assets/${PRODUCT_LAUNCH_PLAN}`) assetReads += 1;
      }
    );
    mountDrive(runtime, new QueryClient());
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    expect(await screen.findByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();
    const readsAfterOpen = assetReads;

    // A tab return in a real browser: visibilitychange at the document (heard at the window
    // by the query client too), then window focus.
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(assetReads).toBeGreaterThan(readsAfterOpen));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(assetReads).toBe(readsAfterOpen + 1);
    expect(screen.getByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();
  });
});

function formAsset(backingBaseId: string | undefined): WorkspaceAsset {
  return {
    id: CUSTOMER_FEEDBACK_SURVEY,
    title: 'Customer Feedback Survey',
    type: 'form',
    folder: 'Operations',
    driveSection: 'shared-drives',
    ownerId: 'cfee272a-fb45-51e4-ae97-94771712ebae',
    updatedAt: '3h ago',
    starred: false,
    linkAccess: 'guest',
    disableDownload: false,
    guests: [],
    description: '',
    backingBaseId,
  };
}

describe('form backing Base', () => {
  it('shows the Base the form is linked to', async () => {
    render(
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <TooltipProvider>
          <FormView asset={formAsset(PRODUCT_ROADMAP)} canEdit />
        </TooltipProvider>
      </AchillesProvider>
    );
    expect(await screen.findByRole('button', { name: 'Product Roadmap (Base)' })).toBeTruthy();
  });

  it('with no link, shows no Base and does not pick the first Base the viewer can see', async () => {
    render(
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <TooltipProvider>
          <FormView asset={formAsset(undefined)} canEdit />
        </TooltipProvider>
      </AchillesProvider>
    );
    expect(await screen.findByPlaceholderText('Edit permission on linked Base required to submit responses')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: /\(Base\)$/ }));
    expectAbsent(screen.queryByRole('button', { name: 'Open in Base →' }));
  });
});
