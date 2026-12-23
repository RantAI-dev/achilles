// A batch of small images uploaded at once on the demo door: each one (300x200, inside the
// 400x400 thumbnail cap) gains a stored thumbnail at its native size, and the batch's list
// refreshes merge through the throttle scheduler: the first landing refreshes at once and
// emptying the queue flushes at once. The one round per window in between rarely fires here,
// because the batch keeps the thread busy; refreshScheduler.test.ts proves it. The bound asserted below is that formula over the batch's elapsed time
// (one read per active list query per round), never one round per file. Every thumbnail
// then appears in the grid without a reload, the last one included; a batch where one
// thumbnail store fails still shows the other thumbnails; a finished file appears in the
// list while a sibling upload is stalled; and an unmount mid-batch followed by a remount
// keeps the attached files visible.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { demoRuntime } from '../../../../api/demoRuntime';
import { ApiError } from '../../../../api/errors';
import type { RuntimeHandle } from '../../../../api/RuntimeProvider';
import type { FetchLike, Transport } from '../../../../api/http';
import { REFRESH_WINDOW_MS } from '../../uploads/refreshScheduler';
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
  return recorded.filter((r) => r.method === 'PUT' && r.path.split('?')[0].endsWith('/thumbnail')).length;
}

/**
 * The merged-refresh bound for a batch lasting `elapsedMs`: the leading refresh, at most one
 * trailing round per window while busy, and the settle flush — per active list query.
 */
function readRoundBound(activeLists: number, elapsedMs: number): number {
  return activeLists * (2 + Math.ceil(elapsedMs / REFRESH_WINDOW_MS));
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

/** Waits until the list-read count stops moving, so every refresh of the batch has landed. */
async function settledListReads(recorded: RecordedRequest[]): Promise<number> {
  let previous = listReads(recorded);
  let stableStreak = 0;
  for (let i = 0; i < 100 && stableStreak < 3; i += 1) {
    await sleep(150);
    const current = listReads(recorded);
    stableStreak = current === previous ? stableStreak + 1 : 0;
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

async function uploadPdfs(names: string[]): Promise<void> {
  const input = document.querySelector('input[type="file"]');
  expect(input).toBeTruthy();
  const files = names.map((name) => new File(['%PDF-1.7 batch upload'], name, { type: 'application/pdf' }));
  await fireEvent.change(input!, { target: { files } });
}

/**
 * A runtime whose first presigned PUT passes and whose later PUTs hang until `release()`
 * (or their abort signal fires): one upload finishes while its sibling stays in flight.
 */
function gatedPutRuntime(recorded: RecordedRequest[]): { runtime: RuntimeHandle; release: () => void } {
  const base = driveRuntime(recorded);
  const demo = demoRuntime!;
  let puts = 0;
  let releaseGate = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const external: FetchLike = (input, init) => {
    puts += 1;
    if (puts === 1) return demo.fetch(input, init);
    return new Promise<Response>((resolve, reject) => {
      gate.then(() => demo.fetch(input, init).then(resolve, reject));
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });
  };
  return {
    runtime: { ...base, router: { ...base.router, external: () => external } },
    release: releaseGate,
  };
}

/**
 * A runtime whose `failAt`-th thumbnail store is refused before it reaches the demo door,
 * on every try: a one-off refusal is retried and lands now, so only a store that keeps
 * refusing leaves its file with the type icon, which is what the test below asserts.
 */
function failingThumbnailRuntime(recorded: RecordedRequest[], failAt: number): { runtime: RuntimeHandle; attempts: () => number } {
  const base = driveRuntime(recorded);
  const inner = base.router.forFeature('workspace');
  let attempts = 0;
  let refusedPath: string | null = null;
  const transport: Transport = {
    async request(req) {
      if (req.method === 'PUT' && req.path.split('?')[0].endsWith('/thumbnail')) {
        attempts += 1;
        if (attempts === failAt) refusedPath = req.path;
        if (req.path === refusedPath) {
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
      return { drawImage: () => {}, fillRect: () => {} };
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
  it('stores every small thumbnail within a time-bounded number of merged list rounds', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded));
    await screen.findByRole('table');
    const baseline = await stableBaseline(recorded);
    const activeLists = distinctListReads(recorded);

    await openNewMenu();
    const startedAt = Date.now();
    await uploadSmallImages(20);

    // Bound (formula, not an exact count): leading round + at most one round per window
    // while busy + the settle flush, per active list query — never one round per file.
    expect(await pollUntil(() => thumbnailPuts(recorded) === 20)).toBe(true);
    const delta = (await settledListReads(recorded)) - baseline;
    expect(delta).toBeGreaterThanOrEqual(activeLists);
    expect(delta).toBeLessThanOrEqual(readRoundBound(activeLists, Date.now() - startedAt));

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
    const startedAt = Date.now();
    await uploadSmallImages(20);

    // Every first try has answered (20 attempts, 19 landed); the refused file's retries
    // continue in the background and never land, so this reading then holds for good.
    expect(await pollUntil(() => attempts() >= 20 && thumbnailPuts(recorded) === 19)).toBe(true);
    const delta = (await settledListReads(recorded)) - baseline;
    expect(delta).toBeGreaterThanOrEqual(activeLists);
    expect(delta).toBeLessThanOrEqual(readRoundBound(activeLists, Date.now() - startedAt));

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

describe('refreshes during a batch', () => {
  it('shows a finished file in the list while a sibling upload is still stalled', async () => {
    const recorded: RecordedRequest[] = [];
    const { runtime, release } = gatedPutRuntime(recorded);
    mountDrive(runtime);
    await screen.findByRole('table');
    await openNewMenu();
    await uploadPdfs(['first.pdf', 'second.pdf']);

    // The second PUT is stalled indefinitely; the finished file must still join the list
    // promptly (the leading-edge refresh), with the sibling row still uploading.
    expect(
      await pollUntil(() => {
        const text = screen.queryByRole('table')?.textContent ?? '';
        return (
          (text.includes('first.pdf') || text.includes('second.pdf')) &&
          screen.queryAllByRole('progressbar').length > 0
        );
      }, 15_000),
    ).toBe(true);
    release();
  }, 60000);

  it('keeps attached files visible after an unmount mid-batch and a remount', async () => {
    const recorded: RecordedRequest[] = [];
    const { runtime } = gatedPutRuntime(recorded);
    // Infinite stale time: a remount only shows the attached file if an invalidation
    // (the leading refresh, flushed again on unmount) marked the cached list stale.
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const mounted = mountDrive(runtime, { client });
    await screen.findByRole('table');
    await openNewMenu();
    await uploadPdfs(['kept-first.pdf', 'kept-second.pdf']);

    // The first file attaches (its PUT passed the gate); the second stays stalled.
    expect(
      await pollUntil(() => recorded.some((r) => r.method === 'POST' && r.path === '/v1/workspace/files')),
    ).toBe(true);
    await sleep(300);
    act(() => mounted.unmount());

    mountDrive(runtime, { client });
    await screen.findByRole('table');
    expect(
      await pollUntil(() => {
        const text = screen.queryByRole('table')?.textContent ?? '';
        return text.includes('kept-first.pdf') || text.includes('kept-second.pdf');
      }, 15_000),
    ).toBe(true);
  }, 60000);
});
