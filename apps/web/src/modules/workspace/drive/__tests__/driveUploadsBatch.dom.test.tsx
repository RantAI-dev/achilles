// A batch of small images uploaded at once on the demo door: each one (300x200, inside the
// 400x400 thumbnail cap) gains a stored thumbnail at its native size, and the whole batch
// merges its list refreshes into one round per busy period of the upload queue — one extra
// read per active list query, the bound asserted below — instead of one round per attach or
// per stored thumbnail. Every thumbnail then appears in the grid without a reload, the
// last one included, and a batch where one thumbnail store fails still refreshes once
// and shows the other thumbnails.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '../../../../api/errors';
import type { RuntimeHandle } from '../../../../api/RuntimeProvider';
import type { Transport } from '../../../../api/http';
import { driveRuntime, mountDrive, resetDemo, type RecordedRequest } from './demoDriveHarness';

/** The list reads this test counts: asset-list GETs, never downloads, details or storage. */
function listReads(recorded: RecordedRequest[]): number {
  return recorded.filter(
    (r) => r.method === 'GET' && (r.path === '/v1/workspace/assets' || r.path.startsWith('/v1/workspace/assets?')),
  ).length;
}

/** The distinct list queries the mount itself read: the active set one refresh round re-reads. */
function distinctListReads(recorded: RecordedRequest[]): number {
  return new Set(
    recorded
      .filter((r) => r.method === 'GET' && (r.path === '/v1/workspace/assets' || r.path.startsWith('/v1/workspace/assets?')))
      .map((r) => r.path),
  ).size;
}

function thumbnailPuts(recorded: RecordedRequest[]): number {
  return recorded.filter((r) => r.method === 'PUT' && r.path.endsWith('/thumbnail')).length;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until `holds` or the deadline passes; the last reading decides the assertion. */
async function pollUntil(holds: () => boolean, deadlineMs = 30_000): Promise<boolean> {
  const end = Date.now() + deadlineMs;
  while (Date.now() < end) {
    if (holds()) return true;
    await sleep(50);
  }
  return holds();
}

/** The initial mount reads settle before the baseline is taken, so a late mount read cannot inflate the delta. */
async function stableBaseline(recorded: RecordedRequest[]): Promise<number> {
  let previous = listReads(recorded);
  for (let i = 0; i < 40; i += 1) {
    await sleep(100);
    const current = listReads(recorded);
    if (current === previous) return current;
    previous = current;
  }
  return previous;
}

/** Every card stage holds an image: the grid minted and resolved each thumbnail. */
function gridImages(): number {
  return [...document.querySelectorAll('[data-drive-thumbnail]')].filter((stage) => stage.querySelector('img')).length;
}

async function openNewMenu(): Promise<void> {
  await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
  await screen.findByRole('menuitem', { name: 'Upload files' });
}

async function uploadSmallImages(count: number): Promise<string[]> {
  const names = Array.from({ length: count }, (_, i) => `photo-${String(i + 1).padStart(2, '0')}.jpg`);
  const input = document.querySelector('input[type="file"]');
  expect(input).toBeTruthy();
  const files = names.map((name) => {
    const bytes = new Uint8Array(1024);
    bytes.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01]);
    return new File([bytes], name, { type: 'image/jpeg' });
  });
  await fireEvent.change(input!, { target: { files } });
  return names;
}

/** A runtime whose `failAt`-th thumbnail store is refused before it reaches the demo door. */
function failingThumbnailRuntime(recorded: RecordedRequest[], failAt: number): { runtime: RuntimeHandle; attempts: () => number } {
  const base = driveRuntime(recorded);
  const inner = base.router.forFeature('workspace');
  let attempts = 0;
  const transport: Transport = {
    async request(req) {
      if (req.method === 'PUT' && req.path.endsWith('/thumbnail')) {
        attempts += 1;
        if (attempts === failAt) {
          throw new ApiError({ status: 502, code: 'internal_error', message: 'thumbnail store failed' });
        }
      }
      return inner.request(req);
    },
  };
  return {
    runtime: { ...base, router: { ...base.router, forFeature: () => transport } },
    attempts: () => attempts,
  };
}

// happy-dom has no bitmap or canvas: stand-ins for this file only, as in driveUploads. The
// bitmap is a small 300x200 image, so the thumbnail maker keeps its native size; the encoder
// answers a minimal real JPEG whose header also reads 300x200 for the demo door's cap check.
const globals = globalThis as { createImageBitmap?: unknown; OffscreenCanvas?: unknown; IntersectionObserver?: unknown };
let previousBitmap: unknown;
let previousCanvas: unknown;
let previousObserver: unknown;

beforeEach(() => {
  previousBitmap = globals.createImageBitmap;
  previousCanvas = globals.OffscreenCanvas;
  previousObserver = globals.IntersectionObserver;
  globals.createImageBitmap = () => Promise.resolve({ width: 300, height: 200, close: () => {} });
  globals.OffscreenCanvas = class {
    constructor(
      public width = 0,
      public height = 0
    ) {}
    getContext() {
      return { drawImage: () => {} };
    }
    async convertToBlob() {
      const jpeg = new Uint8Array([
        0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00,
        0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0xc8, 0x01,
        0x2c, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
      ]);
      return new Blob([jpeg], { type: 'image/jpeg' });
    }
  };
  // Every card is near the viewport at once, so every thumbnail mints.
  globals.IntersectionObserver = class {
    constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
    observe() {
      this.callback([{ isIntersecting: true }]);
    }
    disconnect() {}
    unobserve() {}
  };
});

afterEach(() => {
  cleanup();
  resetDemo();
  globals.createImageBitmap = previousBitmap;
  globals.OffscreenCanvas = previousCanvas;
  globals.IntersectionObserver = previousObserver;
});

describe('a batch of 20 small images', () => {
  it('stores every small thumbnail with one merged round of list reads for the whole batch', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded));
    await screen.findByRole('table');
    const baseline = await stableBaseline(recorded);
    const activeLists = distinctListReads(recorded);

    await openNewMenu();
    const names = await uploadSmallImages(20);

    // Bound: one busy period of the queue (20 enqueued at once, never idle until all settle)
    // merges every attach and thumbnail refresh into one round: exactly one extra read per
    // active list query, never one round per file.
    expect(await pollUntil(() => thumbnailPuts(recorded) === 20)).toBe(true);
    await waitFor(() => {
      for (const name of names) expect(screen.getByText(name)).toBeTruthy();
    });
    expect(listReads(recorded) - baseline).toBe(activeLists);

    await userEvent.click(screen.getByRole('button', { name: 'My Drive' }));
    await screen.findByRole('heading', { name: 'My Drive' });
    await userEvent.click(screen.getByRole('button', { name: 'Grid' }));
    expect(await pollUntil(() => document.querySelectorAll('[data-drive-thumbnail]').length === 20)).toBe(true);
    expect(await pollUntil(() => gridImages() === 20)).toBe(true);
  }, 60000);

  it('still merges the refresh and shows the stored thumbnails when one thumbnail store fails', async () => {
    const recorded: RecordedRequest[] = [];
    const { runtime, attempts } = failingThumbnailRuntime(recorded, 7);
    mountDrive(runtime);
    await screen.findByRole('table');
    const baseline = await stableBaseline(recorded);
    const activeLists = distinctListReads(recorded);

    await openNewMenu();
    const names = await uploadSmallImages(20);

    expect(await pollUntil(() => attempts() === 20 && thumbnailPuts(recorded) === 19)).toBe(true);
    await waitFor(() => {
      for (const name of names) expect(screen.getByText(name)).toBeTruthy();
    });
    expect(listReads(recorded) - baseline).toBe(activeLists);

    await userEvent.click(screen.getByRole('button', { name: 'My Drive' }));
    await screen.findByRole('heading', { name: 'My Drive' });
    await userEvent.click(screen.getByRole('button', { name: 'Grid' }));
    // The refused file keeps its type icon: 19 thumbnail stages, each with its image.
    expect(await pollUntil(() => gridImages() === 19)).toBe(true);
    await sleep(300);
    expect(document.querySelectorAll('[data-drive-thumbnail]').length).toBe(19);
    expect(gridImages()).toBe(19);
  }, 60000);
});
